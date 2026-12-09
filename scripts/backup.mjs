import fs from 'node:fs';
import path from 'node:path';
import { ROOT_DIR, ensureDir, getTimestamp, loadEnv } from '../lib/env.mjs';
import { backupN8n } from './backup-n8n.mjs';
import { backupRender } from './backup-render.mjs';
import { backupSupabase } from './backup-supabase.mjs';

loadEnv();

const args = process.argv.slice(2);
const onlyArg = args.find((a) => a.startsWith('--only='));
const onlyTarget = onlyArg ? onlyArg.split('=')[1].toLowerCase() : null;

const validTargets = ['render', 'n8n', 'supabase'];
if (onlyTarget && !validTargets.includes(onlyTarget)) {
  console.error(`Destino inválido: "${onlyTarget}". Usa: ${validTargets.join(', ')}`);
  process.exit(1);
}

const targets = onlyTarget ? [onlyTarget] : validTargets;
const timestamp = getTimestamp();
const backupsRoot = path.join(ROOT_DIR, 'backups');
const latestDir = path.join(backupsRoot, 'latest');
const snapshotsRoot = path.join(backupsRoot, 'snapshots');
const snapshotDir = path.join(snapshotsRoot, timestamp);

ensureDir(latestDir);
ensureDir(snapshotDir);

console.log(`=== InfraBackup Híbrido (${timestamp}) ===\n`);

let failures = 0;

if (targets.includes('render')) {
  process.stdout.write('[Render] Descargando variables de entorno (bóveda cifrada)... ');
  try {
    const res = await backupRender({ latestDir, snapshotDir });
    console.log(
      `OK (${res.totalVars} variables en ${res.services} servicio(s) -> backups/latest/render_env.enc)`
    );
  } catch (err) {
    failures++;
    console.log(`ERROR\n   -> ${err.message}`);
  }
}

if (targets.includes('n8n')) {
  process.stdout.write('[n8n] Descargando workflows (bóveda + exportación Git-safe)... ');
  try {
    const res = await backupN8n({ latestDir, snapshotDir });
    console.log(
      `OK (${res.count} en bóveda cifrada | ${res.exportedToGit} limpios en workflows/)`
    );
    if (res.blockedWorkflows.length > 0) {
      console.log(
        `\n   [ALERTA SEGURIDAD] ${res.blockedWorkflows.length} workflow(s) bloqueado(s) de workflows/ por contener posibles secretos:`
      );
      for (const bw of res.blockedWorkflows) {
        console.log(`     - "${bw.name}" (ID: ${bw.id}):`);
        for (const f of bw.findings) {
          console.log(`         * Nodo "${f.nodeName}" -> ${f.rule} [${f.masked}]`);
        }
      }
      console.log(
        '   -> Siguen respaldados en tu bóveda cifrada local, pero NO se exportaron a workflows/ para evitar fugas en GitHub.\n'
      );
    }
  } catch (err) {
    failures++;
    console.log(`ERROR\n   -> ${err.message}`);
  }
}

if (targets.includes('supabase')) {
  process.stdout.write('[Supabase] Ejecutando pg_dump + gzip + cifrado... ');
  try {
    const res = await backupSupabase({ latestDir, snapshotDir });
    const kb = (res.gzipBytes / 1024).toFixed(1);
    console.log(`OK (${kb} KB comprimidos -> backups/latest/supabase_db.sql.gz.enc)`);
  } catch (err) {
    if (err.code === 'MISSING_PG_DUMP' && !onlyTarget) {
      console.log(`OMITIDO\n   -> ${err.message}`);
    } else {
      failures++;
      console.log(`ERROR\n   -> ${err.message}`);
    }
  }
}

// Limpieza de snapshots antiguos según retención
const retention = Math.max(1, Number.parseInt(process.env.BACKUP_RETENTION_COUNT || '14', 10) || 14);
if (fs.existsSync(snapshotsRoot)) {
  const dirs = fs
    .readdirSync(snapshotsRoot, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => d.name)
    .sort()
    .reverse();

  for (const oldDir of dirs.slice(retention)) {
    fs.rmSync(path.join(snapshotsRoot, oldDir), { recursive: true, force: true });
  }
}

console.log(`\nSnapshot guardado en: backups/snapshots/${timestamp}`);
if (failures > 0) {
  console.log(`Finalizado con ${failures} error(es).`);
  process.exit(1);
}
console.log('Backup completado correctamente.');
