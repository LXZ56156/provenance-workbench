/** Pure provenance binding, shared with restricted browser runtimes (no CLI imports). */
export function evidenceSupportsFrame(evidence, frame, source) {
  let supported = false;
  const target = String(frame.path).replaceAll('\\', '/');
  const walk = (node, inherited) => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) { for (const value of node) walk(value, inherited); return; }
    const candidate = node.source || node.identity || node;
    const sha1 = candidate.source_sha1 || candidate.sha1, fileId = candidate.file_id || candidate.id;
    const context = { sha1: typeof sha1 === 'string' ? sha1.toUpperCase() : inherited.sha1,
      file_id: typeof fileId === 'string' ? fileId : inherited.file_id };
    if (typeof node.path === 'string' && node.path.replaceAll('\\', '/') === target
      && String(node.sha256 || '').toLowerCase() === frame.sha256.toLowerCase()
      && typeof (node.time_seconds ?? node.seconds) === 'number'
      && Math.abs((node.time_seconds ?? node.seconds) - frame.seconds) < 0.000001
      && context.sha1 === source.sha1 && context.file_id === source.file_id) supported = true;
    for (const value of Object.values(node)) if (typeof value === 'object') walk(value, context);
  };
  walk(evidence, {});
  return supported;
}
