import assert from 'node:assert/strict';
import { decryptBuffer, encryptBuffer } from '../lib/crypto.mjs';
import { getWorkflowFilename, sanitizeWorkflow } from '../lib/sanitize.mjs';
import { maskSecretsInText, scanWorkflowForSecrets } from '../lib/scanner.mjs';

console.log('=== InfraBackup: Pruebas de seguridad y núcleo híbrido ===\n');

// 1. Cifrado AES-256-GCM + scrypt v2
const original = Buffer.from('{"secret":"N8N_ENCRYPTION_KEY_TEST_123456"}', 'utf8');
const encrypted = encryptBuffer(original, 'MiFraseMaestraMuySegura2026!');
const decrypted = decryptBuffer(encrypted, 'MiFraseMaestraMuySegura2026!');
assert.deepEqual(decrypted, original, 'El descifrado debe coincidir exactamente');
assert.throws(
  () => decryptBuffer(encrypted, 'FraseIncorrecta12345'),
  /No se pudo descifrar/,
  'Debe rechazar una passphrase incorrecta'
);
console.log('[OK] Cifrado AES-256-GCM + scrypt v2 y rechazo de clave incorrecta.');

// 2. Sanitización de workflows (elimina pinData, staticData y fuerza active: false)
const dirtyWf = {
  id: '42',
  name: 'Ventas & Cobros (Prod)',
  active: true,
  pinData: { Webhook: [{ email: 'cliente@empresa.com' }] },
  staticData: { lastToken: 'abc' },
  updatedAt: '2026-12-08T10:00:00Z',
  nodes: [{ id: '1', name: 'HTTP Request', webhookId: 'wh-123', parameters: { url: 'https://api.example.com' } }],
  connections: {},
};
const cleanWf = sanitizeWorkflow(dirtyWf);
assert.equal(cleanWf.active, false);
assert.equal('pinData' in cleanWf, false);
assert.equal('staticData' in cleanWf, false);
assert.equal('updatedAt' in cleanWf, false);
assert.equal('webhookId' in cleanWf.nodes[0], false);
assert.equal(getWorkflowFilename(cleanWf), 'ventas_cobros_prod__42.json');
console.log('[OK] Sanitización de workflows (sin pinData/staticData, active: false, nombre determinista).');

// 3. Escáner anti-secretos: debe permitir expresiones n8n y bloquear secretos literales
const safeWf = {
  name: 'Flujo Seguro',
  nodes: [
    {
      name: 'HTTP Request',
      parameters: {
        headerParameters: {
          parameters: [{ name: 'Authorization', value: '={{ "Bearer " + $env.MY_TOKEN }}' }],
        },
      },
    },
  ],
};
assert.equal(scanWorkflowForSecrets(safeWf).safe, true, 'Debe permitir expresiones $env de n8n');

const leakyWf = {
  name: 'Flujo Con Fuga',
  nodes: [
    {
      name: 'OpenAI Call',
      parameters: {
        apiKey: 'sk-proj-1234567890abcdefghijklmnop',
        headerParameters: {
          parameters: [{ name: 'Authorization', value: 'Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.signature123456' }],
        },
      },
    },
  ],
};
const scanResult = scanWorkflowForSecrets(leakyWf);
assert.equal(scanResult.safe, false, 'Debe bloquear workflows con claves hardcodeadas');
assert.ok(scanResult.findings.length >= 2, 'Debe reportar múltiples hallazgos');
console.log(`[OK] Escáner anti-secretos (fail-closed) detectó ${scanResult.findings.length} fugas y permitió expresiones $env.`);

// 4. Enmascarado en logs
const masked = maskSecretsInText('Error conectando a postgresql://postgres:SuperSecret99@db.supabase.co:5432/postgres');
assert.equal(masked.includes('SuperSecret99'), false, 'No debe exponer la contraseña en logs');
console.log('[OK] Enmascarado de credenciales en logs.');

console.log('\nTodas las pruebas pasaron correctamente.');
