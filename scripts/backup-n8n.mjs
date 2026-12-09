import fs from 'node:fs';
import path from 'node:path';
import { writeEncryptedFile } from '../lib/crypto.mjs';
import { ROOT_DIR, ensureDir, requireEnv } from '../lib/env.mjs';
import { getWorkflowFilename, sanitizeWorkflow } from '../lib/sanitize.mjs';
import { maskSecretsInText, scanWorkflowForSecrets } from '../lib/scanner.mjs';

async function fetchAllWorkflows(baseUrl, apiKey) {
  const workflows = [];
  let cursor = null;

  while (true) {
    const url = new URL(`${baseUrl}/api/v1/workflows`);
    url.searchParams.set('limit', '250');
    if (cursor) url.searchParams.set('cursor', cursor);

    const res = await fetch(url, {
      headers: {
        'X-N8N-API-KEY': apiKey,
        Accept: 'application/json',
      },
    });

    if (!res.ok) {
      const body = await res.text();
      throw new Error(
        `n8n API devolvió HTTP ${res.status}: ${maskSecretsInText(body.slice(0, 200))}`
      );
    }

    const body = await res.json();
    const batch = Array.isArray(body?.data) ? body.data : [];
    workflows.push(...batch);

    if (!body?.nextCursor || body.nextCursor === cursor) break;
    cursor = body.nextCursor;
  }

  return workflows;
}

/**
 * Backup híbrido de n8n:
 * 1. Bóveda local cifrada (siempre guarda TODOS los workflows completos en backups/.../n8n_workflows.enc).
 * 2. Exportación Git-safe (workflows/*.json): sanitiza (sin pinData) y escanea secretos (fail-closed).
 *    Si un workflow tiene secretos hardcodeados, se BLOQUEA su escritura en workflows/ y se reporta.
 */
export async function backupN8n({ latestDir, snapshotDir, gitSafeDir = path.join(ROOT_DIR, 'workflows') }) {
  requireEnv(['BACKUP_PASSPHRASE', 'N8N_BASE_URL', 'N8N_API_KEY']);

  const baseUrl = process.env.N8N_BASE_URL.trim().replace(/\/+$/, '');
  const apiKey = process.env.N8N_API_KEY.trim();
  const passphrase = process.env.BACKUP_PASSPHRASE.trim();

  const workflows = await fetchAllWorkflows(baseUrl, apiKey);

  // 1. Bóveda local cifrada (completa)
  const payload = {
    exportedAt: new Date().toISOString(),
    provider: 'n8n',
    baseUrl,
    count: workflows.length,
    workflows,
  };

  ensureDir(latestDir);
  ensureDir(snapshotDir);

  const json = JSON.stringify(payload, null, 2);
  const latestFile = path.join(latestDir, 'n8n_workflows.enc');
  const snapshotFile = path.join(snapshotDir, 'n8n_workflows.enc');

  writeEncryptedFile(latestFile, json, passphrase);
  writeEncryptedFile(snapshotFile, json, passphrase);

  // 2. Exportación híbrida Git-safe (workflows/) con escáner anti-secretos
  ensureDir(gitSafeDir);

  const exportedFiles = new Set();
  const cleanWorkflows = [];
  const blockedWorkflows = [];

  for (const wf of workflows) {
    const sanitized = sanitizeWorkflow(wf);
    const scan = scanWorkflowForSecrets(sanitized);
    const filename = getWorkflowFilename(sanitized);

    if (scan.safe) {
      fs.writeFileSync(
        path.join(gitSafeDir, filename),
        JSON.stringify(sanitized, null, 2) + '\n',
        'utf8'
      );
      exportedFiles.add(filename);
      cleanWorkflows.push({
        id: sanitized.id,
        name: sanitized.name,
        file: filename,
        nodesCount: sanitized.nodes.length,
      });
    } else {
      // Si existía una versión previa en workflows/, eliminarla para evitar dejar datos inseguros
      const existingPath = path.join(gitSafeDir, filename);
      if (fs.existsSync(existingPath)) {
        fs.unlinkSync(existingPath);
      }
      blockedWorkflows.push({
        id: sanitized.id,
        name: sanitized.name,
        findings: scan.findings,
      });
    }
  }

  // Limpiar archivos JSON obsoletos de workflows borrados en n8n
  for (const file of fs.readdirSync(gitSafeDir)) {
    if (file.endsWith('.json') && file !== 'manifest.json' && !exportedFiles.has(file)) {
      fs.unlinkSync(path.join(gitSafeDir, file));
    }
  }

  const manifest = {
    updatedAt: new Date().toISOString(),
    totalInN8n: workflows.length,
    exportedToGit: cleanWorkflows.length,
    blockedBySecretScanner: blockedWorkflows.length,
    workflows: cleanWorkflows,
    blocked: blockedWorkflows.map((b) => ({
      id: b.id,
      name: b.name,
      reasons: b.findings.map((f) => `${f.nodeName} -> ${f.rule}`),
    })),
  };

  fs.writeFileSync(
    path.join(gitSafeDir, 'manifest.json'),
    JSON.stringify(manifest, null, 2) + '\n',
    'utf8'
  );

  return {
    count: workflows.length,
    exportedToGit: cleanWorkflows.length,
    blockedWorkflows,
    latestFile,
    snapshotFile,
    gitSafeDir,
  };
}
