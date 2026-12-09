import crypto from 'node:crypto';
import fs from 'node:fs';

const MAGIC = Buffer.from('INFB', 'ascii'); // 4 bytes
const CURRENT_VERSION = 2; // v1: N=16384, v2: N=32768
const SALT_LEN = 32;
const IV_LEN = 12;
const TAG_LEN = 16;
const KEY_LEN = 32;

const SCRYPT_BY_VERSION = {
  1: { N: 16384, r: 8, p: 1 },
  2: { N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 },
};

function deriveKey(passphrase, salt, version = CURRENT_VERSION) {
  if (!passphrase || passphrase.length < 8) {
    throw new Error('BACKUP_PASSPHRASE debe tener al menos 8 caracteres.');
  }
  const params = SCRYPT_BY_VERSION[version];
  if (!params) {
    throw new Error(`Versión de cifrado no soportada: ${version}`);
  }
  return crypto.scryptSync(passphrase, salt, KEY_LEN, params);
}

/**
 * Cifra un Buffer usando AES-256-GCM + scrypt (v2).
 * Formato binario: [MAGIC 4B][VERSION 1B][SALT 32B][IV 12B][TAG 16B][CIPHERTEXT]
 */
export function encryptBuffer(plainBuffer, passphrase) {
  const salt = crypto.randomBytes(SALT_LEN);
  const iv = crypto.randomBytes(IV_LEN);
  const key = deriveKey(passphrase, salt, CURRENT_VERSION);

  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([cipher.update(plainBuffer), cipher.final()]);
  const tag = cipher.getAuthTag();

  return Buffer.concat([MAGIC, Buffer.from([CURRENT_VERSION]), salt, iv, tag, encrypted]);
}

/**
 * Descifra un Buffer creado con encryptBuffer (compatible con v1 y v2).
 */
export function decryptBuffer(encryptedBuffer, passphrase) {
  const headerLen = MAGIC.length + 1 + SALT_LEN + IV_LEN + TAG_LEN;
  if (encryptedBuffer.length < headerLen) {
    throw new Error('Archivo cifrado inválido o truncado.');
  }

  const magic = encryptedBuffer.subarray(0, 4);
  if (!magic.equals(MAGIC)) {
    throw new Error('Formato de archivo no reconocido (cabecera INFB ausente).');
  }

  const version = encryptedBuffer[4];
  if (!SCRYPT_BY_VERSION[version]) {
    throw new Error(`Versión de cifrado no soportada: ${version}`);
  }

  let offset = 5;
  const salt = encryptedBuffer.subarray(offset, offset + SALT_LEN);
  offset += SALT_LEN;
  const iv = encryptedBuffer.subarray(offset, offset + IV_LEN);
  offset += IV_LEN;
  const tag = encryptedBuffer.subarray(offset, offset + TAG_LEN);
  offset += TAG_LEN;
  const ciphertext = encryptedBuffer.subarray(offset);

  const key = deriveKey(passphrase, salt, version);
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(tag);

  try {
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  } catch {
    throw new Error(
      'No se pudo descifrar el archivo. Verifica que BACKUP_PASSPHRASE sea correcta y el archivo no esté corrupto.'
    );
  }
}

export function writeEncryptedFile(filePath, data, passphrase) {
  const buffer = Buffer.isBuffer(data) ? data : Buffer.from(data, 'utf8');
  const encrypted = encryptBuffer(buffer, passphrase);
  fs.writeFileSync(filePath, encrypted);
  return encrypted.length;
}

export function readEncryptedFile(filePath, passphrase) {
  if (!fs.existsSync(filePath)) {
    throw new Error(`No existe el archivo cifrado: ${filePath}`);
  }
  const encrypted = fs.readFileSync(filePath);
  return decryptBuffer(encrypted, passphrase);
}
