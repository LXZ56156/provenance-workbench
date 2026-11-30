/**
 * Deterministic My Twitter archive naming.
 * Fields: studio-title-[scene]-[performers]-TwitterClip-[date]-[resolution].ext
 * Unknown fields are omitted; nothing is guessed.
 */
const FORBIDDEN = /[<>:"/\\|?*]/g;

export function cleanField(value) {
  if (value === null || value === undefined) return '';
  return String(value)
    .replace(FORBIDDEN, '-')
    .replace(/\s+/g, ' ')
    .replace(/\s*-\s*/g, '-')
    .replace(/-+/g, '-')
    .replace(/^[-\s.]+|[-\s.]+$/g, '')
    .trim();
}

export function normaliseDate(value) {
  if (!value) return '';
  const text = String(value).trim();
  const match = /^(\d{4})[-.](\d{1,2})[-.](\d{1,2})$/.exec(text);
  if (!match) return '';
  const month = String(Number(match[2])).padStart(2, '0');
  const day = String(Number(match[3])).padStart(2, '0');
  const year = Number(match[1]);
  if (year < 1900 || year > 2100 || Number(month) < 1 || Number(month) > 12 || Number(day) < 1 || Number(day) > 31) return '';
  return `${match[1]}.${month}.${day}`;
}

export function normaliseResolution(value) {
  if (value === null || value === undefined || value === '') return '';
  const text = String(value).trim().toLowerCase();
  const match = /^(\d{3,4})p?$/.exec(text);
  if (!match) return '';
  return `${Number(match[1])}p`;
}

export function cleanPerformers(values) {
  if (!Array.isArray(values)) return [];
  const seen = new Set();
  const result = [];
  for (const value of values) {
    if (typeof value !== 'string' || !value.trim() || value.trim().startsWith('@')) continue;
    const name = cleanField(value);
    if (!name || seen.has(name)) continue;
    seen.add(name);
    result.push(name);
  }
  return result;
}

export function buildArchiveName({
  studio, title, scene = null, performers = [], date = null, resolution = null,
  extension = '.mp4', twitterClip = true,
} = {}) {
  const fields = [cleanField(studio), cleanField(title), cleanField(scene), cleanPerformers(performers).join('&')];
  if (twitterClip) fields.push('TwitterClip');
  const dateField = normaliseDate(date);
  if (dateField) fields.push(dateField);
  const resolutionField = normaliseResolution(resolution);
  if (resolutionField) fields.push(resolutionField);
  const present = fields.filter(Boolean);
  if (!cleanField(studio) || !cleanField(title)) {
    const error = new Error('NAMING_MISSING_EVIDENCE: studio and official title are required');
    error.code = 'NAMING_MISSING_EVIDENCE';
    throw error;
  }
  const ext = String(extension || '').startsWith('.') ? String(extension) : `.${extension || 'mp4'}`;
  if (!/^\.[a-z0-9]{1,8}$/i.test(ext)) throw new Error('NAMING_INVALID_EXTENSION');
  const base = present.join('-');
  const name = `${base}${ext}`;
  if (name.length > 240) {
    const error = new Error('NAMING_TOO_LONG');
    error.code = 'NAMING_TOO_LONG';
    throw error;
  }
  return name;
}
