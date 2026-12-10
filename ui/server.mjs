import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readEncryptedFile } from '../lib/crypto.mjs';
import { ROOT_DIR, ensureDir, getTimestamp, loadEnv } from '../lib/env.mjs';
import { maskSecretsInText } from '../lib/scanner.mjs';
import { backupN8n } from '../scripts/backup-n8n.mjs';
import { backupRender } from '../scripts/backup-render.mjs';
import { backupSupabase } from '../scripts/backup-supabase.mjs';
import { pushWorkflowsToN8n } from '../scripts/restore.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const HOST = '127.0.0.1';
const PORT = Number.parseInt(process.env.PORT || '4321', 10) || 4321;
const SESSION_TOKEN = crypto.randomBytes(24).toString('hex');

const ENV_PATH = path.join(ROOT_DIR, '.env');
const LATEST_DIR = path.join(ROOT_DIR, 'backups', 'latest');
const SNAPSHOTS_DIR = path.join(ROOT_DIR, 'backups', 'snapshots');
const WORKFLOWS_DIR = path.join(ROOT_DIR, 'workflows');
const DECRYPTED_DIR = path.join(ROOT_DIR, 'decrypted');

function reloadEnv() {
  if (!fs.existsSync(ENV_PATH)) return false;
  const content = fs.readFileSync(ENV_PATH, 'utf8');
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq === -1) continue;
    const key = line.slice(0, eq).trim();
    let val = line.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    process.env[key] = val;
  }
  return true;
}

loadEnv();

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk;
      if (raw.length > 5 * 1024 * 1024) {
        reject(new Error('Payload demasiado grande'));
        req.destroy();
      }
    });
    req.on('end', () => {
      if (!raw.trim()) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new Error('JSON inválido'));
      }
    });
    req.on('error', reject);
  });
}

function sendJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function getStatusPayload() {
  reloadEnv();
  const hasEnv = fs.existsSync(ENV_PATH);
  const pass = process.env.BACKUP_PASSPHRASE?.trim() || '';
  const decryptedExists = fs.existsSync(DECRYPTED_DIR) && fs.readdirSync(DECRYPTED_DIR).length > 0;

  let manifest = null;
  const manifestPath = path.join(WORKFLOWS_DIR, 'manifest.json');
  if (fs.existsSync(manifestPath)) {
    try {
      manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    } catch {
      manifest = null;
    }
  }

  let snapshots = [];
  if (fs.existsSync(SNAPSHOTS_DIR)) {
    snapshots = fs
      .readdirSync(SNAPSHOTS_DIR, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name)
      .sort()
      .reverse()
      .slice(0, 10);
  }

  return {
    envExists: hasEnv,
    config: {
      N8N_BASE_URL: process.env.N8N_BASE_URL || '',
      RENDER_SERVICE_ID: process.env.RENDER_SERVICE_ID || '',
      N8N_RESTORE_WEBHOOK_URL: process.env.N8N_RESTORE_WEBHOOK_URL || '',
      BACKUP_RETENTION_COUNT: process.env.BACKUP_RETENTION_COUNT || '14',
      hasPassphrase: Boolean(pass),
      weakPassphrase: Boolean(pass) && (pass.length < 16 || pass.includes('cambia-esta-frase')),
      hasN8nKey: Boolean(process.env.N8N_API_KEY?.trim()),
      hasRenderKey: Boolean(process.env.RENDER_API_KEY?.trim()),
      hasSupabaseUrl: Boolean(process.env.SUPABASE_DB_URL?.trim()),
    },
    vault: {
      hasRender: fs.existsSync(path.join(LATEST_DIR, 'render_env.enc')),
      hasN8n: fs.existsSync(path.join(LATEST_DIR, 'n8n_workflows.enc')),
      hasSupabase: fs.existsSync(path.join(LATEST_DIR, 'supabase_db.sql.gz.enc')),
      snapshots,
    },
    gitSafe: manifest,
    security: {
      decryptedExists,
      githubActionExists: fs.existsSync(path.join(ROOT_DIR, '.github', 'workflows', 'n8n-hybrid-backup.yml')),
    },
  };
}

function saveEnvConfig(updates) {
  const allowedKeys = [
    'BACKUP_PASSPHRASE',
    'N8N_BASE_URL',
    'N8N_API_KEY',
    'N8N_RESTORE_WEBHOOK_URL',
    'RENDER_API_KEY',
    'RENDER_SERVICE_ID',
    'SUPABASE_DB_URL',
    'RESTORE_DB_URL',
    'BACKUP_RETENTION_COUNT',
  ];

  const existing = {};
  if (fs.existsSync(ENV_PATH)) {
    for (const rawLine of fs.readFileSync(ENV_PATH, 'utf8').split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith('#')) continue;
      const eq = line.indexOf('=');
      if (eq === -1) continue;
      const k = line.slice(0, eq).trim();
      let v = line.slice(eq + 1).trim();
      if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
        v = v.slice(1, -1);
      }
      existing[k] = v;
    }
  }

  for (const key of allowedKeys) {
    if (typeof updates[key] === 'string' && updates[key].trim() !== '') {
      existing[key] = updates[key].trim();
    }
  }

  const lines = [
    '# Generado por InfraBackup Local UI (NUNCA subir a Git)',
    ...Object.entries(existing).map(([k, v]) => `${k}=${JSON.stringify(v)}`),
    '',
  ];
  fs.writeFileSync(ENV_PATH, lines.join('\n'), 'utf8');
  reloadEnv();
}

function listRestorableWorkflows(source) {
  if (source === 'workflows') {
    if (!fs.existsSync(WORKFLOWS_DIR)) return [];
    const list = [];
    for (const file of fs.readdirSync(WORKFLOWS_DIR)) {
      if (file.endsWith('.json') && file !== 'manifest.json') {
        try {
          const wf = JSON.parse(fs.readFileSync(path.join(WORKFLOWS_DIR, file), 'utf8'));
          list.push({
            id: wf.id || file,
            name: wf.name || file,
            file,
            nodesCount: Array.isArray(wf.nodes) ? wf.nodes.length : 0,
            source: 'workflows',
          });
        } catch {
          // ignore malformed file
        }
      }
    }
    return list;
  }

  const vaultFile = path.join(LATEST_DIR, 'n8n_workflows.enc');
  if (!fs.existsSync(vaultFile) || !process.env.BACKUP_PASSPHRASE?.trim()) return [];
  const plain = readEncryptedFile(vaultFile, process.env.BACKUP_PASSPHRASE.trim());
  const data = JSON.parse(plain.toString('utf8'));
  return (data.workflows || []).map((wf) => ({
    id: String(wf.id || wf.name),
    name: wf.name || 'Sin nombre',
    nodesCount: Array.isArray(wf.nodes) ? wf.nodes.length : 0,
    source: 'vault',
  }));
}

function generateGithubAction() {
  const dir = path.join(ROOT_DIR, '.github', 'workflows');
  ensureDir(dir);
  const yml = `name: n8n Hybrid Backup (Git-Safe)

on:
  schedule:
    # Todos los días a las 03:15 UTC
    - cron: '15 3 * * *'
  workflow_dispatch:

permissions:
  contents: write

jobs:
  backup-workflows:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4

      - uses: actions/setup-node@v4
        with:
          node-version: '22'

      - name: Exportar workflows sanitizados (con escáner anti-secretos)
        env:
          N8N_BASE_URL: \${{ secrets.N8N_BASE_URL }}
          N8N_API_KEY: \${{ secrets.N8N_API_KEY }}
          BACKUP_PASSPHRASE: \${{ secrets.BACKUP_PASSPHRASE }}
        run: npm run backup:n8n

      - name: Guardar cambios limpios en GitHub (solo workflows/)
        run: |
          git config user.name "InfraBackup Bot"
          git config user.email "infrabackup-bot@users.noreply.github.com"
          git add workflows/
          if ! git diff --cached --quiet; then
            git commit -m "chore(backup): sync sanitized n8n workflows"
            git push
          else
            echo "Sin cambios en workflows."
          fi
`;
  const target = path.join(dir, 'n8n-hybrid-backup.yml');
  fs.writeFileSync(target, yml, 'utf8');
  return '.github/workflows/n8n-hybrid-backup.yml';
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url || '/', `http://${HOST}:${PORT}`);

    // Servir interfaz HTML principal con token CSRF de sesión inyectado
    if (req.method === 'GET' && url.pathname === '/favicon.ico') {
      const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="#FF7A45" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><ellipse cx="12" cy="5" rx="9" ry="3"/><path d="M3 12a9 3 0 0 0 5 2.69"/><path d="M21 9.3V5"/><path d="M3 5v14a9 3 0 0 0 6.47 2.88"/><path d="M12 12v4h4"/><path d="M13 20a5 5 0 0 0 9-3 4.5 4.5 0 0 0-4.5-4.5c-1.33 0-2.54.54-3.41 1.41L12 16"/></svg>`;
      res.writeHead(200, { 'Content-Type': 'image/svg+xml; charset=utf-8', 'Cache-Control': 'public, max-age=86400' });
      res.end(svg);
      return;
    }

    if (req.method === 'GET' && url.pathname === '/') {
      const htmlPath = path.join(__dirname, 'index.html');
      const html = fs.readFileSync(htmlPath, 'utf8').replace('__SESSION_TOKEN__', SESSION_TOKEN);
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
      });
      res.end(html);
      return;
    }

    if (req.method === 'GET' && url.pathname === '/api/status') {
      return sendJson(res, 200, getStatusPayload());
    }

    if (req.method === 'GET' && url.pathname === '/api/workflows') {
      reloadEnv();
      const source = url.searchParams.get('source') === 'vault' ? 'vault' : 'workflows';
      return sendJson(res, 200, { source, workflows: listRestorableWorkflows(source) });
    }

    if (req.method === 'GET' && url.pathname === '/api/domain-status') {
      const cf = spawnSync('cloudflared', ['--version'], { encoding: 'utf8', shell: true });
      return sendJson(res, 200, {
        cloudflaredInstalled: cf.status === 0,
        cloudflaredVersion: cf.status === 0 ? (cf.stdout || cf.stderr || '').trim().split(/\r?\n/)[0] : null,
        launcherExists: fs.existsSync(path.join(ROOT_DIR, 'Abrir-Con-Dominio.bat')),
      });
    }

    // Protección CSRF estricta para todos los endpoints POST
    if (req.method === 'POST') {
      const token = req.headers['x-infrabackup-token'];
      if (token !== SESSION_TOKEN) {
        return sendJson(res, 403, { error: 'Token de sesión inválido.' });
      }
    }

    if (req.method === 'POST' && url.pathname === '/api/config') {
      const body = await readJsonBody(req);
      saveEnvConfig(body);
      return sendJson(res, 200, { ok: true, status: getStatusPayload() });
    }

    if (req.method === 'POST' && url.pathname === '/api/test-connections') {
      reloadEnv();
      const results = { n8n: 'no configurada', render: 'no configurada' };

      if (process.env.N8N_BASE_URL && process.env.N8N_API_KEY) {
        try {
          const base = process.env.N8N_BASE_URL.trim().replace(/\/+$/, '');
          const r = await fetch(`${base}/api/v1/workflows?limit=1`, {
            headers: { 'X-N8N-API-KEY': process.env.N8N_API_KEY.trim(), Accept: 'application/json' },
          });
          results.n8n = r.ok ? 'OK' : `ERROR HTTP ${r.status}`;
        } catch (err) {
          results.n8n = `ERROR: ${maskSecretsInText(err.message)}`;
        }
      }

      if (process.env.RENDER_API_KEY && process.env.RENDER_SERVICE_ID) {
        try {
          const first = process.env.RENDER_SERVICE_ID.split(',')[0].trim();
          const r = await fetch(`https://api.render.com/v1/services/${encodeURIComponent(first)}`, {
            headers: { Authorization: `Bearer ${process.env.RENDER_API_KEY.trim()}`, Accept: 'application/json' },
          });
          results.render = r.ok ? 'OK' : `ERROR HTTP ${r.status}`;
        } catch (err) {
          results.render = `ERROR: ${maskSecretsInText(err.message)}`;
        }
      }

      return sendJson(res, 200, { ok: true, results });
    }

    if (req.method === 'POST' && url.pathname === '/api/backup') {
      reloadEnv();
      const body = await readJsonBody(req);
      const target = body.target || 'all';
      const ts = getTimestamp();
      const snapshotDir = path.join(SNAPSHOTS_DIR, ts);
      ensureDir(LATEST_DIR);
      ensureDir(snapshotDir);

      const report = { timestamp: ts, steps: {} };

      if (target === 'all' || target === 'n8n') {
        try {
          const r = await backupN8n({ latestDir: LATEST_DIR, snapshotDir });
          report.steps.n8n = {
            ok: true,
            count: r.count,
            exportedToGit: r.exportedToGit,
            blockedWorkflows: r.blockedWorkflows,
          };
        } catch (err) {
          report.steps.n8n = { ok: false, error: maskSecretsInText(err.message) };
        }
      }

      if (target === 'all' || target === 'render') {
        try {
          const r = await backupRender({ latestDir: LATEST_DIR, snapshotDir });
          report.steps.render = { ok: true, services: r.services, totalVars: r.totalVars };
        } catch (err) {
          report.steps.render = { ok: false, error: maskSecretsInText(err.message) };
        }
      }

      if (target === 'all' || target === 'supabase') {
        try {
          const r = await backupSupabase({ latestDir: LATEST_DIR, snapshotDir });
          report.steps.supabase = { ok: true, gzipBytes: r.gzipBytes };
        } catch (err) {
          report.steps.supabase = {
            ok: false,
            skipped: err.code === 'MISSING_PG_DUMP',
            error: maskSecretsInText(err.message),
          };
        }
      }

      return sendJson(res, 200, { ok: true, report, status: getStatusPayload() });
    }

    if (req.method === 'POST' && url.pathname === '/api/restore/n8n') {
      reloadEnv();
      const body = await readJsonBody(req);
      const source = body.source === 'vault' ? 'vault' : 'workflows';
      const selectedIds = new Set((body.ids || []).map(String));

      let allWorkflows = [];
      if (source === 'workflows') {
        for (const file of fs.readdirSync(WORKFLOWS_DIR)) {
          if (file.endsWith('.json') && file !== 'manifest.json') {
            allWorkflows.push(JSON.parse(fs.readFileSync(path.join(WORKFLOWS_DIR, file), 'utf8')));
          }
        }
      } else {
        const plain = readEncryptedFile(
          path.join(LATEST_DIR, 'n8n_workflows.enc'),
          process.env.BACKUP_PASSPHRASE.trim()
        );
        allWorkflows = JSON.parse(plain.toString('utf8')).workflows || [];
      }

      const chosen =
        selectedIds.size > 0
          ? allWorkflows.filter((wf) => selectedIds.has(String(wf.id || wf.name)))
          : allWorkflows;

      if (chosen.length === 0) {
        return sendJson(res, 400, { error: 'No se seleccionó ningún workflow para restaurar.' });
      }

      const results = await pushWorkflowsToN8n(chosen);
      return sendJson(res, 200, { ok: true, results });
    }

    if (req.method === 'POST' && url.pathname === '/api/clean-decrypted') {
      if (fs.existsSync(DECRYPTED_DIR)) {
        fs.rmSync(DECRYPTED_DIR, { recursive: true, force: true });
      }
      return sendJson(res, 200, { ok: true, status: getStatusPayload() });
    }

    if (req.method === 'POST' && url.pathname === '/api/vault/delete-snapshot') {
      const body = await readJsonBody(req);
      const name = String(body.name || '').trim();
      if (!name || !/^[a-zA-Z0-9_-]+$/.test(name)) {
        return sendJson(res, 400, { error: 'Nombre de snapshot inválido.' });
      }
      const target = path.resolve(SNAPSHOTS_DIR, name);
      if (!target.startsWith(path.resolve(SNAPSHOTS_DIR) + path.sep)) {
        return sendJson(res, 403, { error: 'Ruta no permitida.' });
      }
      if (fs.existsSync(target)) {
        fs.rmSync(target, { recursive: true, force: true });
      }
      return sendJson(res, 200, { ok: true, deleted: name, status: getStatusPayload() });
    }

    if (req.method === 'POST' && url.pathname === '/api/vault/purge') {
      for (const dir of [SNAPSHOTS_DIR, LATEST_DIR, DECRYPTED_DIR]) {
        if (fs.existsSync(dir)) {
          fs.rmSync(dir, { recursive: true, force: true });
        }
      }
      return sendJson(res, 200, { ok: true, status: getStatusPayload() });
    }

    if (req.method === 'POST' && url.pathname === '/api/generate-github-action') {
      const file = generateGithubAction();
      return sendJson(res, 200, { ok: true, file, status: getStatusPayload() });
    }

    if (req.method === 'POST' && url.pathname === '/api/domain-launcher') {
      const body = await readJsonBody(req);
      const tunnelName = String(body.tunnelName || 'infrabackup')
        .replace(/[^a-zA-Z0-9_-]/g, '')
        .slice(0, 40) || 'infrabackup';
      const domain = String(body.domain || '').trim();
      const bat = `@echo off
title InfraBackup + Dominio (${domain || tunnelName})
cd /d "%~dp0"
start "InfraBackup UI" cmd /c "node ui/server.mjs"
timeout /t 2 /nobreak >nul
echo Iniciando tunel Cloudflare hacia http://127.0.0.1:4321 ...
cloudflared tunnel run --url http://127.0.0.1:4321 ${tunnelName}
pause
`;
      fs.writeFileSync(path.join(ROOT_DIR, 'Abrir-Con-Dominio.bat'), bat, 'utf8');
      return sendJson(res, 200, { ok: true, file: 'Abrir-Con-Dominio.bat' });
    }

    sendJson(res, 404, { error: 'Ruta no encontrada' });
  } catch (err) {
    sendJson(res, 500, { error: maskSecretsInText(err.message) });
  }
});

server.listen(PORT, HOST, () => {
  console.log(`\n=======================================================`);
  console.log(`  InfraBackup Local UI activo en: http://${HOST}:${PORT}`);
  console.log(`  Solo accesible desde esta PC (127.0.0.1).`);
  console.log(`  Presiona Ctrl+C para cerrar.`);
  console.log(`=======================================================\n`);
});
