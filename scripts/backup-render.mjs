import path from 'node:path';
import { writeEncryptedFile } from '../lib/crypto.mjs';
import { ensureDir, requireEnv } from '../lib/env.mjs';

async function fetchServiceEnvVars(serviceId, apiKey) {
  const envVars = [];
  let cursor = null;

  while (true) {
    const url = new URL(
      `https://api.render.com/v1/services/${encodeURIComponent(serviceId)}/env-vars`
    );
    url.searchParams.set('limit', '100');
    if (cursor) url.searchParams.set('cursor', cursor);

    const res = await fetch(url, {
      headers: {
        Authorization: `Bearer ${apiKey}`,
        Accept: 'application/json',
      },
    });

    if (!res.ok) {
      const body = await res.text();
      throw new Error(
        `Render API devolvió HTTP ${res.status} para ${serviceId}: ${body.slice(0, 200)}`
      );
    }

    const items = await res.json();
    if (!Array.isArray(items) || items.length === 0) break;

    for (const item of items) {
      if (item?.envVar) {
        envVars.push({
          key: item.envVar.key,
          value: item.envVar.value,
        });
      }
    }

    if (items.length < 100) break;
    const lastCursor = items[items.length - 1]?.cursor;
    if (!lastCursor || lastCursor === cursor) break;
    cursor = lastCursor;
  }

  return envVars;
}

export async function backupRender({ latestDir, snapshotDir }) {
  requireEnv(['BACKUP_PASSPHRASE', 'RENDER_API_KEY', 'RENDER_SERVICE_ID']);

  const apiKey = process.env.RENDER_API_KEY.trim();
  const passphrase = process.env.BACKUP_PASSPHRASE.trim();
  const serviceIds = process.env.RENDER_SERVICE_ID.split(',')
    .map((s) => s.trim())
    .filter(Boolean);

  const payload = {
    exportedAt: new Date().toISOString(),
    provider: 'render',
    services: {},
  };

  let totalVars = 0;
  for (const serviceId of serviceIds) {
    const envVars = await fetchServiceEnvVars(serviceId, apiKey);
    payload.services[serviceId] = envVars;
    totalVars += envVars.length;
  }

  ensureDir(latestDir);
  ensureDir(snapshotDir);

  const json = JSON.stringify(payload, null, 2);
  const latestFile = path.join(latestDir, 'render_env.enc');
  const snapshotFile = path.join(snapshotDir, 'render_env.enc');

  writeEncryptedFile(latestFile, json, passphrase);
  writeEncryptedFile(snapshotFile, json, passphrase);

  return {
    services: serviceIds.length,
    totalVars,
    latestFile,
    snapshotFile,
  };
}
