/**
 * Escáner anti-secretos (fail-closed) para workflows de n8n antes de exportarlos a Git/GitHub.
 * Detecta claves hardcodeadas en nodos (HTTP Request, Code, Set, etc.) e ignora expresiones de n8n (`={{ ... }}`).
 */

const SECRET_PATTERNS = [
  { name: 'OpenAI / Stripe API Key', regex: /\b(sk-(?:proj-|live-|test-)?[A-Za-z0-9_-]{20,})\b/ },
  { name: 'GitHub Token', regex: /\b(gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/ },
  { name: 'Slack Token', regex: /\b(xox[baprs]-[A-Za-z0-9-]{10,})\b/ },
  { name: 'Google API Key', regex: /\b(AIza[0-9A-Za-z_-]{35})\b/ },
  { name: 'AWS Access Key', regex: /\b(AKIA[0-9A-Z]{16})\b/ },
  { name: 'JWT Token', regex: /\b(eyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,})\b/ },
  { name: 'Bearer Token', regex: /\bBearer\s+[A-Za-z0-9._~+/=-]{16,}\b/i },
  { name: 'Basic Auth Header', regex: /\bBasic\s+[A-Za-z0-9+/=]{16,}\b/i },
  { name: 'Database Connection URL with Password', regex: /\b(?:postgres(?:ql)?|mysql|mongodb(?:\+srv)?|redis):\/\/[^:\s/]+:[^@\s/]+@[^\s]+/i },
  { name: 'Telegram Bot Token', regex: /\b\d{8,10}:[A-Za-z0-9_-]{35}\b/ },
  { name: 'Private Key Block', regex: /-----BEGIN [A-Z ]*PRIVATE KEY-----/ },
  { name: 'Render API Key', regex: /\brnd_[A-Za-z0-9]{20,}\b/ },
];

const SENSITIVE_KEY_REGEX =
  /^(?:api[_-]?key|secret|token|password|passwd|pwd|authorization|x-api-key|access[_-]?token|private[_-]?key|client[_-]?secret|supabase[_-]?key|service[_-]?role[_-]?key)$/i;

function isN8nExpression(value) {
  const trimmed = value.trim();
  return trimmed.startsWith('={{') || (trimmed.includes('{{') && trimmed.includes('}}') && trimmed.includes('$'));
}

function maskSnippet(str) {
  const clean = String(str).replace(/\s+/g, ' ').trim();
  if (clean.length <= 10) return '***';
  return `${clean.slice(0, 4)}...${clean.slice(-3)} (${clean.length} chars)`;
}

function scanValue(val, fieldPath, nodeName, findings, parentKey = '') {
  if (val === null || val === undefined) return;

  if (typeof val === 'string') {
    const trimmed = val.trim();
    if (!trimmed || isN8nExpression(trimmed)) return;

    // 1. Patrones conocidos de secretos
    for (const rule of SECRET_PATTERNS) {
      const match = trimmed.match(rule.regex);
      if (match) {
        findings.push({
          nodeName,
          fieldPath,
          rule: rule.name,
          masked: maskSnippet(match[0]),
        });
        return;
      }
    }

    // 2. Clave de objeto sensible con valor literal largo (ej. { "apiKey": "mi-clave-123456" })
    if (SENSITIVE_KEY_REGEX.test(parentKey) && trimmed.length >= 12 && !trimmed.startsWith('http')) {
      findings.push({
        nodeName,
        fieldPath,
        rule: `Campo sensible hardcodeado (${parentKey})`,
        masked: maskSnippet(trimmed),
      });
    }
    return;
  }

  if (Array.isArray(val)) {
    // Detectar pares name/value típicos de headers HTTP en n8n: { name: "Authorization", value: "..." }
    for (let i = 0; i < val.length; i++) {
      const item = val[i];
      if (
        item &&
        typeof item === 'object' &&
        typeof item.name === 'string' &&
        typeof item.value === 'string' &&
        SENSITIVE_KEY_REGEX.test(item.name.trim())
      ) {
        const v = item.value.trim();
        if (v.length >= 8 && !isN8nExpression(v)) {
          findings.push({
            nodeName,
            fieldPath: `${fieldPath}[${i}].value (${item.name})`,
            rule: `Header/parámetro sensible hardcodeado (${item.name})`,
            masked: maskSnippet(v),
          });
          continue;
        }
      }
      scanValue(item, `${fieldPath}[${i}]`, nodeName, findings, parentKey);
    }
    return;
  }

  if (typeof val === 'object') {
    for (const [k, v] of Object.entries(val)) {
      scanValue(v, fieldPath ? `${fieldPath}.${k}` : k, nodeName, findings, k);
    }
  }
}

/**
 * Escanea un workflow de n8n completo.
 * @returns {{ safe: boolean, findings: Array<{ nodeName: string, fieldPath: string, rule: string, masked: string }> }}
 */
export function scanWorkflowForSecrets(wf) {
  const findings = [];
  const nodes = Array.isArray(wf.nodes) ? wf.nodes : [];

  for (const node of nodes) {
    const nodeName = node.name || node.id || 'Unnamed Node';
    if (node.parameters) {
      scanValue(node.parameters, 'parameters', nodeName, findings);
    }
  }

  return {
    safe: findings.length === 0,
    findings,
  };
}

/**
 * Enmascara credenciales dentro de URLs o mensajes de error antes de imprimir en logs.
 */
export function maskSecretsInText(text) {
  if (!text) return '';
  let out = String(text);
  // Enmascarar contraseñas en URIs tipo postgresql://user:pass@host
  out = out.replace(/((?:postgres(?:ql)?|mysql|mongodb(?:\+srv)?|redis):\/\/[^:\s/]+:)[^@\s/]+(@)/gi, '$1***$2');
  // Enmascarar tokens conocidos
  for (const rule of SECRET_PATTERNS) {
    out = out.replace(new RegExp(rule.regex.source, rule.regex.flags.includes('g') ? rule.regex.flags : rule.regex.flags + 'g'), '[REDACTED]');
  }
  return out;
}
