/**
 * Sanitiza un workflow de n8n para exportación segura y limpia en Git/GitHub.
 * - Elimina `pinData` y `staticData` (pueden contener datos reales de clientes o tokens).
 * - Elimina metadatos volátiles que ensucian `git diff` (updatedAt, versionId, triggerCount, etc.).
 */
export function sanitizeWorkflow(wf) {
  const clean = {
    id: wf.id ?? null,
    name: wf.name ?? 'Untitled Workflow',
    active: false, // En repositorio siempre se almacena inactivo por seguridad al restaurar
    nodes: Array.isArray(wf.nodes)
      ? wf.nodes.map((node) => {
          const copy = { ...node };
          // Eliminar cualquier pinData o metadato de ejecución incrustado si existiera
          delete copy.webhookId;
          return copy;
        })
      : [],
    connections: wf.connections ?? {},
    settings: wf.settings ?? {},
    tags: Array.isArray(wf.tags)
      ? wf.tags.map((t) => (typeof t === 'string' ? t : { name: t.name }))
      : [],
  };

  return clean;
}

/**
 * Genera un nombre de archivo determinista y seguro para Git.
 */
export function getWorkflowFilename(wf) {
  const safeName = String(wf.name || 'workflow')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-zA-Z0-9._-]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .toLowerCase()
    .slice(0, 64);

  const safeId = String(wf.id || 'noid').replace(/[^a-zA-Z0-9_-]+/g, '');
  return `${safeName || 'workflow'}__${safeId}.json`;
}
