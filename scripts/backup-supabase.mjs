import { spawnSync } from 'node:child_process';
import path from 'node:path';
import zlib from 'node:zlib';
import { writeEncryptedFile } from '../lib/crypto.mjs';
import { ensureDir, requireEnv } from '../lib/env.mjs';
import { maskSecretsInText } from '../lib/scanner.mjs';

/**
 * Extrae parámetros seguros de la URL PostgreSQL para pasar la contraseña por PGPASSWORD
 * en vez de exponerla en la línea de comandos.
 */
export function buildPgEnvAndArgs(dbUrl) {
  const parsed = new URL(dbUrl);
  const env = { ...process.env };
  if (parsed.password) {
    env.PGPASSWORD = decodeURIComponent(parsed.password);
  }
  const args = [
    '-h', parsed.hostname,
    '-p', parsed.port || '5432',
    '-U', decodeURIComponent(parsed.username || 'postgres'),
    '-d', decodeURIComponent(parsed.pathname.replace(/^\//, '') || 'postgres'),
  ];
  const sslmode = parsed.searchParams.get('sslmode');
  if (sslmode) {
    env.PGSSLMODE = sslmode;
  } else if (parsed.hostname.includes('supabase')) {
    env.PGSSLMODE = 'require';
  }
  return { env, args };
}

export async function backupSupabase({ latestDir, snapshotDir }) {
  requireEnv(['BACKUP_PASSPHRASE', 'SUPABASE_DB_URL']);

  const dbUrl = process.env.SUPABASE_DB_URL.trim();
  const passphrase = process.env.BACKUP_PASSPHRASE.trim();

  const check = spawnSync('pg_dump', ['--version'], {
    encoding: 'utf8',
    shell: true,
  });

  if (check.status !== 0) {
    const err = new Error(
      'pg_dump no está instalado en este equipo. Instala PostgreSQL Client Tools (ej: `winget install PostgreSQL.PostgreSQL`) y agrégalo al PATH para ejecutar dumps locales de Supabase.'
    );
    err.code = 'MISSING_PG_DUMP';
    throw err;
  }

  const { env, args } = buildPgEnvAndArgs(dbUrl);

  const dump = spawnSync(
    'pg_dump',
    ['--no-owner', '--no-acl', '--format=plain', ...args],
    {
      env,
      maxBuffer: 512 * 1024 * 1024, // 512 MB
      shell: false,
    }
  );

  if (dump.error) {
    throw new Error(`Error ejecutando pg_dump: ${maskSecretsInText(dump.error.message)}`);
  }

  if (dump.status !== 0) {
    const stderr = dump.stderr ? maskSecretsInText(dump.stderr.toString('utf8').trim()) : 'Error desconocido';
    throw new Error(`pg_dump falló (código ${dump.status}): ${stderr}`);
  }

  const sqlBuffer = dump.stdout;
  const gzipped = zlib.gzipSync(sqlBuffer, { level: 9 });

  ensureDir(latestDir);
  ensureDir(snapshotDir);

  const latestFile = path.join(latestDir, 'supabase_db.sql.gz.enc');
  const snapshotFile = path.join(snapshotDir, 'supabase_db.sql.gz.enc');

  writeEncryptedFile(latestFile, gzipped, passphrase);
  writeEncryptedFile(snapshotFile, gzipped, passphrase);

  return {
    rawBytes: sqlBuffer.length,
    gzipBytes: gzipped.length,
    latestFile,
    snapshotFile,
  };
}
