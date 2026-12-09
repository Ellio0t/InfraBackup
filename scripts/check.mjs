import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { ROOT_DIR, loadEnv } from '../lib/env.mjs';

const { loaded, envPath } = loadEnv();

console.log('=== InfraBackup: Diagnóstico de entorno y seguridad ===\n');

if (!loaded) {
  console.log(`[!] No se encontró .env en ${envPath}`);
  console.log('    Copia .env.example a .env o configúralo desde la interfaz visual (npm run ui).\n');
} else {
  console.log('[OK] .env cargado correctamente.\n');
}

// Alertas de seguridad
const decryptedDir = path.join(ROOT_DIR, 'decrypted');
if (fs.existsSync(decryptedDir) && fs.readdirSync(decryptedDir).length > 0) {
  console.log('[ALERTA SEGURIDAD] Existen archivos en texto plano en ./decrypted/');
  console.log('                   Ejecuta `npm run restore -- --clean` cuando termines de usarlos.\n');
}

const pass = process.env.BACKUP_PASSPHRASE?.trim() || '';
if (pass && (pass.length < 16 || pass.includes('cambia-esta-frase'))) {
  console.log('[ALERTA SEGURIDAD] BACKUP_PASSPHRASE es débil o usa el valor de ejemplo. Usa >= 16 caracteres.\n');
}

const vars = [
  { key: 'BACKUP_PASSPHRASE', required: true },
  { key: 'RENDER_API_KEY', required: false },
  { key: 'RENDER_SERVICE_ID', required: false },
  { key: 'N8N_BASE_URL', required: false },
  { key: 'N8N_API_KEY', required: false },
  { key: 'N8N_RESTORE_WEBHOOK_URL', required: false },
  { key: 'SUPABASE_DB_URL', required: false },
];

console.log('Variables de entorno:');
for (const { key, required } of vars) {
  const val = process.env[key]?.trim();
  const status = val ? 'OK' : required ? 'FALTA (OBLIGATORIA)' : 'no configurada';
  console.log(`  - ${key}: ${status}`);
}

console.log('\nHerramientas locales:');
for (const tool of ['node', 'pg_dump', 'psql', 'git']) {
  const res = spawnSync(tool, ['--version'], { encoding: 'utf8', shell: true });
  if (res.status === 0) {
    const version = (res.stdout || res.stderr || '').trim().split(/\r?\n/)[0];
    console.log(`  - ${tool}: OK (${version})`);
  } else {
    const hint =
      tool === 'pg_dump' || tool === 'psql'
        ? ' (opcional: necesario solo para dump/restore local de Supabase)'
        : '';
    console.log(`  - ${tool}: NO ENCONTRADO${hint}`);
  }
}

console.log('\nConectividad API:');

if (process.env.RENDER_API_KEY && process.env.RENDER_SERVICE_ID) {
  const firstService = process.env.RENDER_SERVICE_ID.split(',')[0].trim();
  try {
    const res = await fetch(
      `https://api.render.com/v1/services/${encodeURIComponent(firstService)}`,
      {
        headers: {
          Authorization: `Bearer ${process.env.RENDER_API_KEY.trim()}`,
          Accept: 'application/json',
        },
      }
    );
    if (res.ok) {
      const data = await res.json();
      console.log(`  - Render API (${firstService}): OK (${data.name || 'servicio accesible'})`);
    } else {
      console.log(`  - Render API (${firstService}): ERROR HTTP ${res.status}`);
    }
  } catch (err) {
    console.log(`  - Render API: ERROR (${err.message})`);
  }
} else {
  console.log('  - Render API: omitido (faltan RENDER_API_KEY o RENDER_SERVICE_ID)');
}

if (process.env.N8N_BASE_URL && process.env.N8N_API_KEY) {
  const baseUrl = process.env.N8N_BASE_URL.trim().replace(/\/+$/, '');
  try {
    const res = await fetch(`${baseUrl}/api/v1/workflows?limit=1`, {
      headers: {
        'X-N8N-API-KEY': process.env.N8N_API_KEY.trim(),
        Accept: 'application/json',
      },
    });
    if (res.ok) {
      console.log(`  - n8n API (${baseUrl}): OK`);
    } else {
      console.log(`  - n8n API (${baseUrl}): ERROR HTTP ${res.status}`);
    }
  } catch (err) {
    console.log(`  - n8n API: ERROR (${err.message})`);
  }
} else {
  console.log('  - n8n API: omitido (faltan N8N_BASE_URL o N8N_API_KEY)');
}

console.log('');
