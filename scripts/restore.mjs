import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { readEncryptedFile } from '../lib/crypto.mjs';
import { ROOT_DIR, ensureDir, loadEnv, requireEnv } from '../lib/env.mjs';
import { maskSecretsInText } from '../lib/scanner.mjs';
import { buildPgEnvAndArgs } from './backup-supabase.mjs';

loadEnv();

const args = process.argv.slice(2);
const hasFlag = (flag) => args.includes(flag);
const getFlagValue = (flag) => {
  const idx = args.indexOf(flag);
  if (idx !== -1 && args[idx + 1] && !args[idx + 1].startsWith('--')) {
    return args[idx + 1];
  }
  const prefixed = args.find((a) => a.startsWith(`${flag}=`));
  return prefixed ? prefixed.slice(flag.length + 1) : null;
};

const latestDir = path.join(ROOT_DIR, 'backups', 'latest');
const decryptedDir = path.join(ROOT_DIR, 'decrypted');
const workflowsGitDir = path.join(ROOT_DIR, 'workflows');

function printHelp() {
  console.log(`
=== InfraBackup: Herramienta de Descifrado y Restauración Segura ===

Uso:
  npm run restore -- --all
      Descifra todos los backups recientes (Render, n8n, Supabase) en ./decrypted/
      (modo seguro: NO modifica producción).

  npm run restore -- --n8n [--from=workflows|vault] [--apply --confirm] [--workflow=<id-o-nombre>]
      Sin --apply: descifra los workflows de la bóveda en ./decrypted/n8n/.
      Con --apply --confirm: importa/actualiza workflows directo en n8n vía API
      (SIEMPRE en estado inactivo active:false por seguridad).

  npm run restore -- --render [--file <ruta.enc>] [--apply --confirm]
      Descifra render_env.enc a ./decrypted/render_env.json y archivos .env por servicio.
      Con --apply: muestra el DIFF contra Render antes de aplicar.
      Con --apply --confirm: sube las variables de vuelta a Render por API (PUT).

  npm run restore -- --supabase [--file <ruta.enc>] [--apply --confirm] [--target-db <url>] [--allow-overwrite-source]
      Descifra y descomprime supabase_db.sql.gz.enc a ./decrypted/supabase_db.sql.
      Con --apply --confirm: ejecuta psql contra --target-db (o RESTORE_DB_URL).
      Bloquea sobrescribir SUPABASE_DB_URL salvo que pases --allow-overwrite-source.

  npm run restore -- --trigger-n8n-restore
      Dispara el webhook N8N_RESTORE_WEBHOOK_URL configurado en .env.

  npm run restore -- --clean
      Elimina la carpeta ./decrypted/ para no dejar archivos sensibles en texto plano.

  npm run decrypt -- <ruta-al-archivo.enc>
      Descifra cualquier archivo .enc individual en ./decrypted/.
`);
}

function sanitizeFileName(name) {
  return String(name || 'workflow')
    .replace(/[^a-zA-Z0-9._-]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 80);
}

/**
 * Importa una lista de workflows a n8n vía API, siempre con active: false.
 * Reutilizable tanto desde CLI como desde la UI local.
 */
export async function pushWorkflowsToN8n(workflowsToImport) {
  requireEnv(['N8N_BASE_URL', 'N8N_API_KEY']);
  const baseUrl = process.env.N8N_BASE_URL.trim().replace(/\/+$/, '');
  const apiKey = process.env.N8N_API_KEY.trim();

  // Obtener lista actual para saber si actualizar (PUT) o crear (POST)
  const existingMap = new Map();
  let cursor = null;
  while (true) {
    const url = new URL(`${baseUrl}/api/v1/workflows`);
    url.searchParams.set('limit', '250');
    if (cursor) url.searchParams.set('cursor', cursor);
    const res = await fetch(url, {
      headers: { 'X-N8N-API-KEY': apiKey, Accept: 'application/json' },
    });
    if (!res.ok) throw new Error(`Error listando workflows en n8n: HTTP ${res.status}`);
    const body = await res.json();
    for (const item of body.data || []) {
      existingMap.set(item.name, item.id);
      existingMap.set(String(item.id), item.id);
    }
    if (!body.nextCursor || body.nextCursor === cursor) break;
    cursor = body.nextCursor;
  }

  const results = [];
  for (const wf of workflowsToImport) {
    const payload = {
      name: wf.name || 'Restored Workflow',
      nodes: wf.nodes || [],
      connections: wf.connections || {},
      settings: wf.settings || {},
    };

    const existingId =
      (wf.id && existingMap.get(String(wf.id))) || existingMap.get(payload.name) || null;

    const method = existingId ? 'PUT' : 'POST';
    const endpoint = existingId
      ? `${baseUrl}/api/v1/workflows/${encodeURIComponent(existingId)}`
      : `${baseUrl}/api/v1/workflows`;

    const res = await fetch(endpoint, {
      method,
      headers: {
        'X-N8N-API-KEY': apiKey,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify(payload),
    });

    if (!res.ok) {
      const text = await res.text();
      results.push({
        name: payload.name,
        status: 'error',
        error: `HTTP ${res.status}: ${maskSecretsInText(text.slice(0, 160))}`,
      });
      continue;
    }

    const saved = await res.json();
    // Asegurar que quede desactivado (active: false) tras restaurar
    if (saved.active) {
      await fetch(`${baseUrl}/api/v1/workflows/${encodeURIComponent(saved.id)}/deactivate`, {
        method: 'POST',
        headers: { 'X-N8N-API-KEY': apiKey },
      }).catch(() => {});
    }

    results.push({
      name: payload.name,
      id: saved.id,
      action: existingId ? 'updated' : 'created',
      status: 'ok',
      active: false,
    });
  }

  return results;
}

async function restoreRender({ filePath, apply, confirm }) {
  requireEnv(['BACKUP_PASSPHRASE']);
  const src = filePath || path.join(latestDir, 'render_env.enc');
  const plain = readEncryptedFile(src, process.env.BACKUP_PASSPHRASE.trim());
  const data = JSON.parse(plain.toString('utf8'));

  ensureDir(decryptedDir);
  const jsonOut = path.join(decryptedDir, 'render_env.json');
  fs.writeFileSync(jsonOut, JSON.stringify(data, null, 2), 'utf8');

  const services = data.services || {};
  for (const [serviceId, envVars] of Object.entries(services)) {
    const lines = envVars.map(({ key, value }) => `${key}=${JSON.stringify(value ?? '')}`);
    fs.writeFileSync(
      path.join(decryptedDir, `render_${serviceId}.env`),
      lines.join('\n') + '\n',
      'utf8'
    );
  }

  console.log(`[Render] Descifrado en ./decrypted/render_env.json (${Object.keys(services).length} servicio(s)).`);

  if (apply) {
    requireEnv(['RENDER_API_KEY']);
    const apiKey = process.env.RENDER_API_KEY.trim();

    for (const [serviceId, backupVars] of Object.entries(services)) {
      // Obtener estado actual para mostrar DIFF de seguridad
      const curRes = await fetch(
        `https://api.render.com/v1/services/${encodeURIComponent(serviceId)}/env-vars?limit=100`,
        { headers: { Authorization: `Bearer ${apiKey}`, Accept: 'application/json' } }
      );
      if (curRes.ok) {
        const curItems = await curRes.json();
        const curMap = new Map(curItems.map((i) => [i.envVar.key, i.envVar.value]));
        const bakMap = new Map(backupVars.map((v) => [v.key, v.value]));

        const added = [...bakMap.keys()].filter((k) => !curMap.has(k));
        const removed = [...curMap.keys()].filter((k) => !bakMap.has(k));
        const changed = [...bakMap.keys()].filter((k) => curMap.has(k) && curMap.get(k) !== bakMap.get(k));

        console.log(`\n[Render DIFF para ${serviceId}]`);
        console.log(`  + Agregar (${added.length}): ${added.join(', ') || 'ninguna'}`);
        console.log(`  ~ Modificar (${changed.length}): ${changed.join(', ') || 'ninguna'}`);
        console.log(`  - Eliminar (${removed.length}): ${removed.join(', ') || 'ninguna'}`);
      }

      if (!confirm) {
        console.log('\n[Render] Modo simulación. Agrega --confirm para aplicar estos cambios en Render.');
        continue;
      }

      const res = await fetch(
        `https://api.render.com/v1/services/${encodeURIComponent(serviceId)}/env-vars`,
        {
          method: 'PUT',
          headers: {
            Authorization: `Bearer ${apiKey}`,
            'Content-Type': 'application/json',
            Accept: 'application/json',
          },
          body: JSON.stringify(backupVars.map(({ key, value }) => ({ key, value }))),
        }
      );

      if (!res.ok) {
        const body = await res.text();
        throw new Error(
          `Error restaurando Render (${serviceId}) HTTP ${res.status}: ${maskSecretsInText(body.slice(0, 200))}`
        );
      }
      console.log(`[Render] Variables restauradas en el servicio ${serviceId} (${backupVars.length} vars).`);
    }
  }
}

async function restoreN8n({ filePath, from, apply, confirm, workflowFilter }) {
  let workflows = [];

  if (from === 'workflows') {
    if (!fs.existsSync(workflowsGitDir)) {
      throw new Error('No existe la carpeta ./workflows/. Ejecuta primero un backup de n8n.');
    }
    for (const file of fs.readdirSync(workflowsGitDir)) {
      if (file.endsWith('.json') && file !== 'manifest.json') {
        const wf = JSON.parse(fs.readFileSync(path.join(workflowsGitDir, file), 'utf8'));
        workflows.push(wf);
      }
    }
    console.log(`[n8n] Cargados ${workflows.length} workflow(s) desde ./workflows/ (Git-safe).`);
  } else {
    requireEnv(['BACKUP_PASSPHRASE']);
    const src = filePath || path.join(latestDir, 'n8n_workflows.enc');
    const plain = readEncryptedFile(src, process.env.BACKUP_PASSPHRASE.trim());
    const data = JSON.parse(plain.toString('utf8'));
    workflows = Array.isArray(data.workflows) ? data.workflows : [];

    const n8nOutDir = path.join(decryptedDir, 'n8n');
    ensureDir(n8nOutDir);
    fs.writeFileSync(path.join(n8nOutDir, 'all_workflows.json'), JSON.stringify(data, null, 2), 'utf8');

    for (const wf of workflows) {
      const fname = `${sanitizeFileName(wf.name || wf.id)}_${wf.id || 'noid'}.json`;
      fs.writeFileSync(path.join(n8nOutDir, fname), JSON.stringify(wf, null, 2), 'utf8');
    }
    console.log(`[n8n] ${workflows.length} workflow(s) descifrados en ./decrypted/n8n/`);
  }

  if (workflowFilter) {
    const q = workflowFilter.toLowerCase();
    workflows = workflows.filter(
      (wf) => String(wf.id || '').toLowerCase() === q || String(wf.name || '').toLowerCase().includes(q)
    );
    console.log(`[n8n] Filtro "${workflowFilter}" -> ${workflows.length} workflow(s) seleccionados.`);
  }

  if (apply) {
    if (!confirm) {
      console.log('[n8n] Modo simulación. Agrega --confirm para importar estos workflows a n8n (en estado active:false):');
      for (const wf of workflows) {
        console.log(`  - ${wf.name} (ID: ${wf.id || 'nuevo'})`);
      }
      return;
    }

    const results = await pushWorkflowsToN8n(workflows);
    for (const r of results) {
      if (r.status === 'ok') {
        console.log(`  [OK] ${r.name} -> ${r.action} (ID: ${r.id}, active: false)`);
      } else {
        console.log(`  [ERROR] ${r.name} -> ${r.error}`);
      }
    }
  }
}

async function restoreSupabase({ filePath, apply, confirm, targetDb, allowOverwriteSource }) {
  requireEnv(['BACKUP_PASSPHRASE']);
  const src = filePath || path.join(latestDir, 'supabase_db.sql.gz.enc');
  const gzipped = readEncryptedFile(src, process.env.BACKUP_PASSPHRASE.trim());
  const sql = zlib.gunzipSync(gzipped);

  ensureDir(decryptedDir);
  const sqlOut = path.join(decryptedDir, 'supabase_db.sql');
  fs.writeFileSync(sqlOut, sql);

  console.log(
    `[Supabase] Dump descifrado y descomprimido en ./decrypted/supabase_db.sql (${(sql.length / 1024).toFixed(1)} KB).`
  );

  if (apply) {
    if (!confirm) {
      console.log('[Supabase] --apply requiere --confirm para ejecutar psql sobre la base de datos.');
      return;
    }

    const dbUrl = (targetDb || process.env.RESTORE_DB_URL || '').trim();
    const sourceUrl = (process.env.SUPABASE_DB_URL || '').trim();

    if (!dbUrl) {
      throw new Error(
        'Por seguridad, especifica --target-db <url> o configura RESTORE_DB_URL en .env. Si realmente deseas sobrescribir SUPABASE_DB_URL, pasa --target-db "$env:SUPABASE_DB_URL" --allow-overwrite-source.'
      );
    }

    if (sourceUrl && dbUrl === sourceUrl && !allowOverwriteSource) {
      throw new Error(
        'Bloqueado por seguridad: el destino coincide con SUPABASE_DB_URL (origen). Agrega --allow-overwrite-source si estás 100% seguro de sobrescribir producción.'
      );
    }

    const check = spawnSync('psql', ['--version'], { encoding: 'utf8', shell: true });
    if (check.status !== 0) {
      throw new Error('psql no está instalado. Instala PostgreSQL Client Tools y agrégalo al PATH.');
    }

    const { env, args: pgArgs } = buildPgEnvAndArgs(dbUrl);
    console.log('[Supabase] Ejecutando restauración con psql...');
    const res = spawnSync('psql', ['--set', 'ON_ERROR_STOP=1', ...pgArgs, '-f', sqlOut], {
      env,
      stdio: 'inherit',
      shell: false,
    });

    if (res.status !== 0) {
      throw new Error(`psql finalizó con código ${res.status}`);
    }
    console.log('[Supabase] Restauración SQL completada.');
  }
}

async function triggerN8nRestoreWebhook() {
  requireEnv(['N8N_RESTORE_WEBHOOK_URL']);
  const url = process.env.N8N_RESTORE_WEBHOOK_URL.trim();
  const headers = { 'Content-Type': 'application/json' };
  if (process.env.N8N_RESTORE_WEBHOOK_SECRET?.trim()) {
    headers['X-Restore-Secret'] = process.env.N8N_RESTORE_WEBHOOK_SECRET.trim();
  }

  const res = await fetch(url, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      source: 'InfraBackup',
      triggeredAt: new Date().toISOString(),
    }),
  });

  const body = await res.text();
  if (!res.ok) {
    throw new Error(
      `Webhook RESTORE_BACKUP devolvió HTTP ${res.status}: ${maskSecretsInText(body.slice(0, 200))}`
    );
  }
  console.log(`[n8n] Webhook RESTORE_BACKUP disparado correctamente (HTTP ${res.status}).`);
}

function decryptArbitrary(fileArg) {
  requireEnv(['BACKUP_PASSPHRASE']);
  if (!fileArg) {
    throw new Error('Indica la ruta del archivo .enc a descifrar. Ej: npm run decrypt -- backups/latest/render_env.enc');
  }
  const absPath = path.isAbsolute(fileArg) ? fileArg : path.resolve(ROOT_DIR, fileArg);
  const plain = readEncryptedFile(absPath, process.env.BACKUP_PASSPHRASE.trim());

  ensureDir(decryptedDir);
  let baseName = path.basename(absPath).replace(/\.enc$/i, '');
  let outBuffer = plain;

  if (baseName.endsWith('.gz')) {
    outBuffer = zlib.gunzipSync(plain);
    baseName = baseName.replace(/\.gz$/i, '');
  }

  const outPath = path.join(decryptedDir, baseName);
  fs.writeFileSync(outPath, outBuffer);
  console.log(`[OK] Descifrado en: ${path.relative(ROOT_DIR, outPath)}`);
}

// Solo ejecutar CLI si este archivo es invocado directamente
const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));

if (isMain) {
  if (args.length === 0 || hasFlag('--help') || hasFlag('-h')) {
    printHelp();
    process.exit(0);
  }

  try {
    if (hasFlag('--clean')) {
      if (fs.existsSync(decryptedDir)) {
        fs.rmSync(decryptedDir, { recursive: true, force: true });
        console.log('[OK] Carpeta ./decrypted/ eliminada.');
      } else {
        console.log('[OK] No había archivos en ./decrypted/.');
      }
      process.exit(0);
    }

    if (hasFlag('--decrypt')) {
      const fileArg = getFlagValue('--decrypt') || args.find((a) => !a.startsWith('--'));
      decryptArbitrary(fileArg);
      process.exit(0);
    }

    if (hasFlag('--trigger-n8n-restore')) {
      await triggerN8nRestoreWebhook();
      process.exit(0);
    }

    const filePath = getFlagValue('--file');
    const apply = hasFlag('--apply');
    const confirm = hasFlag('--confirm');
    const targetDb = getFlagValue('--target-db');
    const from = getFlagValue('--from') || 'vault';
    const workflowFilter = getFlagValue('--workflow');
    const allowOverwriteSource = hasFlag('--allow-overwrite-source');

    if (hasFlag('--all')) {
      const renderSrc = path.join(latestDir, 'render_env.enc');
      const n8nSrc = path.join(latestDir, 'n8n_workflows.enc');
      const supaSrc = path.join(latestDir, 'supabase_db.sql.gz.enc');

      if (fs.existsSync(renderSrc)) await restoreRender({ filePath: renderSrc, apply: false, confirm: false });
      if (fs.existsSync(n8nSrc)) await restoreN8n({ filePath: n8nSrc, from: 'vault', apply: false, confirm: false });
      if (fs.existsSync(supaSrc)) await restoreSupabase({ filePath: supaSrc, apply: false, confirm: false });
      console.log('\nRecuerda ejecutar `npm run restore -- --clean` cuando termines de inspeccionar los archivos.');
      process.exit(0);
    }

    if (hasFlag('--render')) await restoreRender({ filePath, apply, confirm });
    if (hasFlag('--n8n')) await restoreN8n({ filePath, from, apply, confirm, workflowFilter });
    if (hasFlag('--supabase')) await restoreSupabase({ filePath, apply, confirm, targetDb, allowOverwriteSource });
  } catch (err) {
    console.error(`\n[ERROR] ${maskSecretsInText(err.message)}`);
    process.exit(1);
  }
}
