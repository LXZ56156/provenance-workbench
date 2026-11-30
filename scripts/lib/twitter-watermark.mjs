/**
 * Extract official domains, platform handles and studio brands from OCR text.
 * Watermark text is evidence, not a confirmed scene.
 */
const PLATFORM_HANDLE = /\b(onlyfans|fansly|loyalfans|manyvids|fanvue)\.(?:com|tv|app)\s*(?:\/|\|)\s*@?([a-z0-9_.-]{2,40})/gi;
const DOMAIN = /\b((?:[a-z0-9-]+\.)+(?:com|net|org|xxx|tv|app|co|io))\b/gi;
const BRANDS = [
  ['bangbros', /bang\s*bros/i],
  ['nympho', /nympho|mynfho/i],
  ['evilangel', /evil\s*angel/i],
  ['trueanal', /true\s*anal|trueanal/i],
  ['allanal', /all\s*anal|allanal/i],
  ['analonly', /anal\s*only|analonly/i],
  ['swallowed', /swallowed/i],
  ['pervcity', /perv\s*city|pervcity/i],
  ['realmikeadriano', /realmikeadriano|mike\s*adriano/i],
  ['julesjordan', /j?ules\s*j?ordan/i],
  ['blacked', /blacked/i],
  ['tushy', /tushy/i],
  ['vixen', /vixen/i],
  ['brazzers', /brazzers/i],
];

const PLATFORM_URL = {
  onlyfans: handle => `https://onlyfans.com/${handle}`,
  fansly: handle => `https://fansly.com/${handle}`,
  loyalfans: handle => `https://www.loyalfans.com/${handle}`,
  manyvids: handle => `https://www.manyvids.com/Profile/${handle}`,
  fanvue: handle => `https://www.fanvue.com/${handle}`,
};

function cleanHandle(value) {
  return String(value || '').toLowerCase().replace(/[^a-z0-9_.-]+/g, '').replace(/^@+/, '').slice(0, 40);
}

export function extractWatermarks(texts) {
  const text = (Array.isArray(texts) ? texts : [texts]).filter(Boolean).join(' \n ');
  const handles = new Map();
  for (const match of text.matchAll(PLATFORM_HANDLE)) {
    const platform = match[1].toLowerCase();
    const handle = cleanHandle(match[2]);
    if (!platform || !handle || handle.length < 2) continue;
    const key = `${platform}:${handle}`;
    if (!handles.has(key)) handles.set(key, {
      platform, handle, url: PLATFORM_URL[platform]?.(handle) || null,
    });
  }
  const domains = [...new Set([...text.matchAll(DOMAIN)].map(match => match[1].toLowerCase()))]
    .filter(domain => !/^(?:www\.)?(?:google|bing|yandex)\./i.test(domain));
  const brands = [];
  for (const [brand, pattern] of BRANDS) if (pattern.test(text)) brands.push(brand);
  const list = [...handles.values()];
  const pruned = list.filter(handle => !list.some(other => {
    if (other === handle || other.platform !== handle.platform || other.handle.length <= handle.handle.length) return false;
    const core = handle.handle.slice(1);
    return other.handle.endsWith(handle.handle) || other.handle.includes(handle.handle)
      || (core.length >= 6 && other.handle.includes(core));
  }));
  return { text: text.slice(0, 4000), handles: pruned, domains, brands };
}

/** Per-frame vote counts for brands, domains and handles. */
export function extractWatermarkVotes(images) {
  const frames = (Array.isArray(images) ? images : []).map((item, index) => ({
    index, text: typeof item === 'string' ? item : String(item?.text || ''),
  }));
  const brands = new Map();
  const domains = new Map();
  const handles = new Map();
  for (const frame of frames) {
    const extracted = extractWatermarks([frame.text]);
    for (const brand of extracted.brands) {
      if (!brands.has(brand)) brands.set(brand, { brand, count: 0, frames: [] });
      const row = brands.get(brand); row.count += 1; row.frames.push(frame.index);
    }
    for (const domain of extracted.domains) {
      if (!domains.has(domain)) domains.set(domain, { domain, count: 0, frames: [] });
      const row = domains.get(domain); row.count += 1; row.frames.push(frame.index);
    }
    for (const handle of extracted.handles) {
      const key = `${handle.platform}:${handle.handle}`;
      if (!handles.has(key)) handles.set(key, { ...handle, count: 0, frames: [] });
      const row = handles.get(key); row.count += 1; row.frames.push(frame.index);
    }
  }
  const byCount = (left, right) => right.count - left.count || left.frames[0] - right.frames[0];
  return {
    frame_count: frames.length,
    brands: [...brands.values()].sort(byCount),
    domains: [...domains.values()].sort(byCount),
    handles: [...handles.values()].sort(byCount),
    confident_brands: [...brands.values()].filter(row => row.count >= 2).map(row => row.brand),
    confident_handles: [...handles.values()].filter(row => row.count >= 2).map(row => row.handle),
  };
}
