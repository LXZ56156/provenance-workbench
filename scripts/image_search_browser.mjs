/** Browser adapters for an existing, explicitly selected Cua browser. No filesystem or network API. */
import { uploadYandexImage } from './lib/yandex-api.mjs';
const URLS = { google_lens: 'https://lens.google.com', yandex: 'https://yandex.com/images/' };
const uiTails = new WeakMap();
const noticesByTab = new WeakMap();

export function externalLinks(candidates, limit = 5) {
  const byUrl = new Map();
  for (const candidate of candidates) {
    const title = String(candidate.text ?? candidate.title ?? '').replace(/\s+/g, ' ').trim().slice(0, 140);
    if (/^\d+\s*[×x]\s*\d+$/i.test(title) || candidate.visible === false) continue;
    let url;
    try { url = new URL(candidate.url ?? candidate.href); } catch { continue; }
    const host = url.hostname.toLowerCase();
    if (!['http:', 'https:'].includes(url.protocol) || /(^|\.)(google|yandex)\.(?:[a-z]{2,3}|(?:co|com)\.[a-z]{2})$/.test(host)
      || /(^|\.)(gstatic|googleusercontent|googleapis|yandexusercontent|yastatic)\.(?:com|net|ru)$/.test(host)) continue;
    const item = byUrl.get(url.href) || { title: '', url: url.href };
    if (title && !item.title) item.title = title;
    for (const key of ['result_text', 'snippet', 'publisher']) {
      if (!item[key] && typeof candidate[key] === 'string' && candidate[key].trim()) item[key] = candidate[key].trim().slice(0, key === 'publisher' ? 200 : 2000);
    }
    if (!item.thumbnail && candidate.thumbnail && typeof candidate.thumbnail === 'object') item.thumbnail = { ...candidate.thumbnail };
    byUrl.set(url.href, item);
  }
  return [...byUrl.values()].filter(item => item.title).slice(0, limit).map((item, index) => ({ ...item, result_rank: index + 1 }));
}
function resultObservationKey(url, matches) {
  const value = `${url ?? ''}\n${matches.map(item => item.url).join('\n')}`;
  let hash = 2166136261;
  for (let i = 0; i < value.length; i++) hash = Math.imul(hash ^ value.charCodeAt(i), 16777619);
  return `${matches.length}:${(hash >>> 0).toString(16)}`;
}

export function lensCoordinates(labels) {
  return labels.map(label => {
    const left = /(?:left|right)\s*:?\s*(-?[\d.]+)\s*%/i.exec(label);
    const top = /(?:top|bottom)\s*:?\s*(-?[\d.]+)\s*%/i.exec(label);
    return { label, left: left ? Number(left[1]) : null, top: top ? Number(top[1]) : null };
  });
}
export function lensIsFull(labels) {
  if (!Array.isArray(labels) || labels.length !== 4) return false;
  const expected = new Map([
    ['top left', [0, 0]], ['top right', [100, 0]],
    ['bottom left', [0, 100]], ['bottom right', [100, 100]],
  ]);
  const seen = new Set();
  for (const label of labels) {
    const corner = /^(top left|top right|bottom left|bottom right) corner\b/i.exec(String(label).trim())?.[1]?.toLowerCase();
    if (!corner || seen.has(corner)) return false;
    const point = lensCoordinates([String(label)])[0];
    const [left, top] = expected.get(corner);
    if (point.left !== left || point.top !== top) return false;
    seen.add(corner);
  }
  return seen.size === expected.size;
}
export function yandexIsFull(style) {
  const values = {};
  for (const part of String(style ?? '').split(';')) {
    const m = /^\s*(left|top|width|height)\s*:\s*(-?[\d.]+)\s*(%|px)?\s*$/i.exec(part);
    if (m && (m[3] === '%' || Number(m[2]) === 0)) values[m[1].toLowerCase()] = Number(m[2]);
  }
  return values.left === 0 && values.top === 0 && values.width === 100 && values.height === 100;
}
export function yandexUrlCropIsFull(value) {
  try {
    const crop = new URL(value).searchParams.get('crop');
    const coordinates = crop?.split(';').map(Number) ?? [];
    return coordinates.length === 4 && coordinates.every(Number.isFinite)
      && coordinates[0] === 0 && coordinates[1] === 0 && coordinates[2] === 1 && coordinates[3] === 1;
  } catch { return false; }
}
function yandexScopeIsFull(state) {
  return state.trimmers.length === 1 && yandexIsFull(state.trimmers[0].style) && yandexUrlCropIsFull(state.url);
}
const MAX_SCOPE_DRAGS_PER_CORNER = 3;
function deadline(timeoutMs) {
  const end = Date.now() + timeoutMs;
  return () => {
    const left = end - Date.now();
    if (left <= 0) { const e = new Error('Image search timeout'); e.name = 'TimeoutError'; throw e; }
    return { timeoutMs: left };
  };
}
async function serialUI(tab, fn) {
  if (!tab || (typeof tab !== 'object' && typeof tab !== 'function')) return fn();
  const previous = uiTails.get(tab) || Promise.resolve();
  let release;
  const tail = new Promise(resolve => { release = resolve; });
  uiTails.set(tab, tail);
  await previous;
  try { return await fn(); } finally { release(); if (uiTails.get(tab) === tail) uiTails.delete(tab); }
}
async function chooserUpload(tab, button, imagePath, remaining, record) {
  let control = button === 'Select file'
    ? tab.playwright.locator('button.CbirPanel-FileControlsButton')
    : tab.playwright.getByRole('button', { name: button, exact: true });
  try {
    await control.waitFor({ state: 'visible', timeoutMs: Math.min(4000, remaining().timeoutMs) });
  } catch (error) {
    if (button === 'upload a file') {
      control = tab.playwright.locator('button, [role="button"], span[role="button"], div[role="button"], .DV7the').filter({ hasText: /上传文件|选择文件|upload a file|upload an image/i }).first();
      await control.waitFor({ state: 'visible', timeoutMs: Math.min(4000, remaining().timeoutMs) });
    } else {
      throw error;
    }
  }
  let nativePoint;
  if (record.entry_tab_reused && typeof tab.click === 'function') {
    const rects = await control.evaluateAll(elements => elements.map(e => {
      const r=e.getBoundingClientRect();return {x:r.x,y:r.y,width:r.width,height:r.height};
    }));
    if (rects.length===1 && rects[0].width>0 && rects[0].height>0) {
      await tab.getScreenshot({emit:false});
      nativePoint=[rects[0].x+rects[0].width/2,rects[0].y+rects[0].height/2];
    }
  }
  const chooserPromise = tab.playwright.waitForEvent('filechooser', { timeoutMs: Math.min(8000, remaining().timeoutMs) });
  chooserPromise.catch(() => {});
  record.chooser_requested = true;
  if (nativePoint) { record.native_upload_click=true; await tab.click(nativePoint); }
  else await control.click(remaining());
  const chooser = await chooserPromise;
  record.chooser_received = true;
  await chooser.setFiles([imagePath], remaining());
}
async function lensState(tab) {
  const entries = await tab.playwright.locator('body').evaluateAll(elements => elements.map(body => {
    const visible = e => { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0 && getComputedStyle(e).visibility !== 'hidden' && getComputedStyle(e).display !== 'none'; };
    const rect = e => { const r = e.getBoundingClientRect(); return { x: r.x, y: r.y, width: r.width, height: r.height }; };
    const controlSelector = 'button,[role="button"],input[type="button"],input[type="submit"]';
    const dragHit = slider => {
      const bounds = rect(slider), doc = body.ownerDocument;
      if (typeof doc.elementFromPoint !== 'function') return { checked: false, blocked: true, reason: 'hit_test_unavailable' };
      const hit = doc.elementFromPoint(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2);
      if (!hit) return { checked: true, blocked: true, reason: 'point_not_visible' };
      const tag = String(hit.tagName || '').toUpperCase();
      if (hit.closest?.(controlSelector)) return { checked: true, blocked: true, reason: 'interactive_control', tag };
      if (hit === slider || slider.contains?.(hit)
        || tag === 'IMG' && hit.getAttribute('alt') === 'Visually searched image') return { checked: true, blocked: false, tag };
      for (let layer = hit; layer && layer !== body; layer = layer.parentElement) {
        if (layer.contains?.(slider)) break;
        if (layer.querySelector?.(controlSelector)
          && !layer.querySelector?.('img[alt="Visually searched image"]')
          && !layer.querySelector?.('[role="slider"], input[type="range"]')) {
          return { checked: true, blocked: true, reason: 'interactive_overlay', tag };
        }
      }
      return { checked: true, blocked: false, tag };
    };
    const exactUrl = (() => {
      try { return new URL(body.ownerDocument.location.href).searchParams.get('udm') === '48'; }
      catch { return false; }
    })();
    const referencedText = (element, attribute) => (element.getAttribute(attribute) || '').split(/\s+/).filter(Boolean)
      .map(id => body.ownerDocument.getElementById(id)?.innerText || body.ownerDocument.getElementById(id)?.textContent || '')
      .join(' ');
    return {
      images: [...body.querySelectorAll('img[alt="Visually searched image"]')].filter(visible).map(e => ({...rect(e),has_src:Boolean(e.currentSrc||e.getAttribute('src')),naturalWidth:Number(e.naturalWidth)||0,naturalHeight:Number(e.naturalHeight)||0,complete:e.complete===true})),
      viewport: { width: body.ownerDocument.defaultView.innerWidth, height: body.ownerDocument.defaultView.innerHeight },
      url:body.ownerDocument.location.href,title:body.ownerDocument.title.slice(0,140),
      captcha:/are you a robot|unusual traffic|verify you are human|подтвердите|капч|验证码|人机验证/i.test(body.innerText),
      safe_search_hidden:/Results hidden by SafeSearch/i.test(body.innerText),
      policy_refusal:/I must decline|I must politely refuse|I cannot (?:process|fulfill|assist|discuss|analyze|describe)|unable to process or assist with sexually explicit|contains sexually explicit|sexually explicit (?:images|content)|content policy|请恕我无法协助处理|无法协助处理或描述此类包含成人内容|包含成人内容|不适合展示|内容政策/i.test(body.innerText),
      no_results_explicit:[...body.querySelectorAll('#search,#center_col,#rso,[role="main"]')].filter(visible)
        .some(e=>/No exact matches found|No matches for your search|No results found/i.test(e.innerText||'')),
      exact_available:[...body.querySelectorAll('a,[role=link]')].some(e=>visible(e)&&(e.textContent.trim()==='Exact matches'||e.textContent.trim()==='完全匹配')),
      expired:[...body.querySelectorAll('button,[role="button"]')].some(e=>visible(e)&&(e.getAttribute('aria-label')||e.innerText||'').trim()==='Expired visual search'),
      exact_selected:exactUrl||[...body.querySelectorAll('a,[role=link]')].some(e=>visible(e)&&(e.textContent.trim()==='Exact matches'||e.textContent.trim()==='完全匹配')&&(e.getAttribute('aria-disabled')==='true'||!!e.querySelector('[aria-current=page]'))),
      sliders: [...body.querySelectorAll('[role="slider"], input[type="range"]')]
        .filter(e => /corner of search area/i.test(e.getAttribute('aria-label') || '') && visible(e))
        .map(e => {
          const label = e.getAttribute('aria-label') || '';
          const coordinateText = [e.getAttribute('aria-valuetext'), e.getAttribute('aria-description'), e.getAttribute('title'),
            referencedText(e, 'aria-describedby'), referencedText(e, 'aria-labelledby')].filter(Boolean).join(' ');
          return { label: [label, coordinateText].filter(Boolean).join(' '), aria_label: label,
            aria_value_text: e.getAttribute('aria-valuetext') || '', rect: rect(e), drag_hit: dragHit(e),
            range_type: e.getAttribute('data-corner-type'), range_value: e.value ?? null };
        }),
      buttons: [...body.querySelectorAll('button,[role="button"]')].filter(visible).map(e => e.getAttribute('aria-label') || e.innerText || '').filter(name=>/^(?:Edit visual search|Collapse Lensed image dropdown)$/i.test(name.trim())),
      result_link_count: [...body.querySelectorAll('#search a[href]')].length,
    };
  }));
  return entries[0] ?? { images: [], sliders: [], buttons: [] };
}
async function expandLens(tab, remaining) {
  const state = await lensState(tab);
  const edit = state.buttons.find(name => /^Edit visual search$/i.test(name.trim()));
  if (edit) {
    // Google's collapsed editor can sit in a scrolled result page; clicking there may not open it.
    if (typeof tab.scroll === 'function') await tab.scroll([500, 300], 'up', 5);
    await tab.playwright.getByRole('button', { name: edit, exact: true }).click({ timeoutMs: Math.min(8000, remaining().timeoutMs) });
    await observeNavigation(tab);
  }
}

function lensCornerAtFull(state, corner) {
  const slider = state.sliders.find(item => item.label.toLowerCase().startsWith(corner + ' corner'));
  if (!slider) return false;
  const point = lensCoordinates([slider.label])[0];
  const targetX = corner.includes('right') ? 100 : 0;
  const targetY = corner.includes('bottom') ? 100 : 0;
  return point.left === targetX && point.top === targetY;
}

// Lens sometimes renders its four crop handles as overlapping range inputs.
// Their value->percentage mapping is page/aspect dependent, so calibrate each
// edge with 0/100 probes instead of assuming value === percent.
const LENS_RANGE_EDGES = [
  { type: '0', edge: 'left', target: 0 },
  { type: '1', edge: 'top', target: 0 },
  { type: '3', edge: 'right', target: 100 },
  { type: '2', edge: 'bottom', target: 100 },
];
const rangeDelay = ms => new Promise(resolve => setTimeout(resolve, ms));
function parseEdgePercent(label, edge) {
  const match = String(label || '').match(new RegExp(edge + '\\s+(\\d+)%', 'i'));
  return match ? Number(match[1]) : null;
}
async function readLensRanges(tab) {
  return tab.playwright.evaluate(() => [...document.querySelectorAll('input[type=range][data-corner-type]')]
    .map(el => ({ type: el.getAttribute('data-corner-type'), value: el.value, label: el.getAttribute('aria-label') || '' })));
}
async function setLensRange(tab, type, value) {
  return tab.playwright.evaluate(({ type, value }) => {
    const el = [...document.querySelectorAll('input[type=range][data-corner-type]')]
      .find(item => item.getAttribute('data-corner-type') === String(type));
    if (!el) return false;
    el.value = String(value);
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    return true;
  }, { type, value });
}
async function readLensRangeLabel(tab, type) {
  return tab.playwright.evaluate(type => {
    const el = [...document.querySelectorAll('input[type=range][data-corner-type]')]
      .find(item => item.getAttribute('data-corner-type') === String(type));
    return el ? el.getAttribute('aria-label') || '' : null;
  }, type);
}
async function normalizeLensRanges(tab, { delayMs = 300 } = {}) {
  const initial = await readLensRanges(tab);
  if (!Array.isArray(initial) || initial.length !== 4 || initial.some(item => !item.type)) {
    return { full: false, reason: 'range_controls_unavailable', initial };
  }
  const probes = [];
  for (const spec of LENS_RANGE_EDGES) {
    const current = initial.find(item => item.type === spec.type);
    if (!current) continue;
    await setLensRange(tab, spec.type, 0);
    await rangeDelay(delayMs);
    const label0 = await readLensRangeLabel(tab, spec.type);
    await setLensRange(tab, spec.type, 100);
    await rangeDelay(delayMs);
    const label100 = await readLensRangeLabel(tab, spec.type);
    const v0 = parseEdgePercent(label0, spec.edge);
    const v100 = parseEdgePercent(label100, spec.edge);
    let targetValue = null;
    if (v0 !== null && v100 !== null && v0 !== v100) {
      targetValue = Math.max(0, Math.min(100, Math.round(((spec.target - v0) / (v100 - v0)) * 100)));
      await setLensRange(tab, spec.type, targetValue);
      await rangeDelay(delayMs);
    }
    const finalLabel = await readLensRangeLabel(tab, spec.type);
    probes.push({ ...spec, current_label: current.label, label0, label100, v0, v100, target_value: targetValue, final_label: finalLabel });
  }
  const final = await readLensRanges(tab);
  const labels = final.map(item => item.label);
  const full = final.length === 4
    && finiteLens({ sliders: labels.map(label => ({ label })) })
    && lensIsFull(labels);
  return { full, initial, probes, final };
}

/** Bounded, idempotent corner correction; only observed geometry proves completion. */
async function normalizeLensUnlocked(tab, { timeoutMs = 12000, previous = null } = {}) {
  const remaining = deadline(timeoutMs);
  const before = await lensState(tab);
  const drags = [...(previous?.drags ?? [])];
  let latest = before;
  const result = (after, pending = false, reason = null, extra = {}) => ({
    full_frame_verified: finiteLens(after) && imageLoaded(after.images) && lensIsFull(after.sliders.map(x => x.label)),
    before: previous?.before ?? before, after, drags, pending, reason, ...extra,
  });
  const budgetAvailable = () => {
    try { remaining(); return true; }
    catch (error) { if (error.name === 'TimeoutError') return false; throw error; }
  };
  const geometryReady = state => {
    const centers = state.sliders.map(slider => ({
      x: slider.rect.x + slider.rect.width / 2,
      y: slider.rect.y + slider.rect.height / 2,
    }));
    return centers.length === 4 && state.sliders.every(slider => slider.rect.width > 0 && slider.rect.height > 0)
      && centers.every((center, index) => Number.isFinite(center.x) && Number.isFinite(center.y)
        && centers.slice(index + 1).every(other => Math.hypot(center.x - other.x, center.y - other.y) > 1));
  };
  if (!finiteLens(before)) return result(before, true, 'corner_geometry_not_ready');
  if (imageLoaded(before.images) && lensIsFull(before.sliders.map(x => x.label))) return result(before);
  let rangeNormalization = null;
  if (!geometryReady(before) && before.sliders.some(slider => slider.range_type !== null)) {
    rangeNormalization = await normalizeLensRanges(tab);
    if (rangeNormalization.full) {
      const after = await lensState(tab);
      return result(after, false, null, { range_normalization: rangeNormalization });
    }
  }
  const corners = ['top left', 'bottom right'];
  const addAlternativeCorners = () => { for (const corner of ['top right', 'bottom left']) if (!corners.includes(corner)) corners.push(corner); };
  for (const corner of corners) {
    const knownSlider = latest.sliders.find(slider => slider.label.toLowerCase().startsWith(corner + ' corner'));
    if (corner === 'bottom right' && knownSlider?.drag_hit?.checked === true && knownSlider.drag_hit.blocked) {
      addAlternativeCorners(); continue; // Do not spend/reset the obscured corner's persisted attempts.
    }
    for (let attempt = drags.filter(item => item.corner === corner).length; attempt < MAX_SCOPE_DRAGS_PER_CORNER; attempt++) {
      if (!budgetAvailable()) return result(latest, true, 'scope_processing');
      const currentState = await lensState(tab); latest = currentState;
      if (!finiteLens(currentState) || !imageLoaded(currentState.images)) return result(currentState, true, 'scope_processing');
      if (lensIsFull(currentState.sliders.map(x => x.label))) return result(currentState);
      if (lensCornerAtFull(currentState, corner)) break;
      // During Lens editor expansion, all four slider rectangles can overlap at the image center.
      // Finite ARIA labels alone do not make those transient drag coordinates usable.
      if (!geometryReady(currentState)) return result(currentState, true, 'corner_geometry_not_ready',
        rangeNormalization ? { range_normalization: rangeNormalization } : {});
      const image = currentState.images
        .map(item => {
          const width = Math.max(0, Math.min(item.x + item.width, currentState.viewport.width) - Math.max(item.x, 0));
          const height = Math.max(0, Math.min(item.y + item.height, currentState.viewport.height) - Math.max(item.y, 0));
          return { ...item, visibleArea: width * height };
        })
        .filter(item => item.visibleArea > 0)
        .sort((a, b) => b.visibleArea - a.visibleArea)[0];
      const slider = currentState.sliders.find(x => x.label.toLowerCase().startsWith(corner + ' corner'));
      if (!image || !slider) return result(currentState, true, 'corner_geometry_not_ready');
      if (slider.drag_hit?.checked !== true || slider.drag_hit.blocked !== false) {
        if (corner === 'bottom right' && slider.drag_hit?.checked === true && slider.drag_hit.blocked) { addAlternativeCorners(); break; }
        return result(currentState, true, 'corner_drag_point_obscured');
      }
      if (!budgetAvailable()) return result(currentState, true, 'scope_processing');
      const from = [slider.rect.x + slider.rect.width / 2, slider.rect.y + slider.rect.height / 2];
      const to = [corner.includes('right') ? image.x + image.width : image.x,
        corner.includes('bottom') ? image.y + image.height : image.y];
      const drag = { corner, from, to };
      drags.push(drag); // A dispatched action consumes an attempt even when completion is uncertain.
      try { await tab.drag(from, to); }
      catch (error) {
        if (['blocked_policy', 'blocked_captcha'].includes(failureStatus(error))) throw error;
        return { ...result(currentState, true, 'drag_completion_uncertain'), error: String(error?.message ?? error).slice(0, 300) };
      }
      const afterDrag = await lensState(tab); latest = afterDrag;
      if (afterDrag.captcha) throw new Error('CAPTCHA blocks image query');
      drag.labels = afterDrag.sliders.map(x => x.label);
      if (!finiteLens(afterDrag) || !imageLoaded(afterDrag.images)) return result(afterDrag, true, 'scope_processing');
      // Check the completed action before another deadline check or another drag.
      if (lensIsFull(drag.labels)) return result(afterDrag);
      if (lensCornerAtFull(afterDrag, corner)) break;
      // A still-finite but unchanged/partial label can be an asynchronous update.
      // Save this attempt and observe again in the next bounded collection call.
      return result(afterDrag, true, 'scope_processing');
    }
  }
  const after = await lensState(tab);
  const full = finiteLens(after) && imageLoaded(after.images) && lensIsFull(after.sliders.map(x => x.label));
  return result(after, !finiteLens(after) || !imageLoaded(after.images), full ? null : finiteLens(after) ? 'scope_not_full_after_auto_adjustment' : 'corner_geometry_not_ready');
}

async function yandexState(tab) {
  const entries = await tab.playwright.locator('body').evaluateAll(elements => elements.map(body => {
    const visible = e => { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0 && getComputedStyle(e).visibility !== 'hidden' && getComputedStyle(e).display !== 'none'; };
    const rect = e => { const r = e.getBoundingClientRect(); return { x: r.x, y: r.y, width: r.width, height: r.height }; };
    const url = body.ownerDocument.location.href;
    const sitesPage = new URL(url).searchParams.get('cbir_page') === 'sites';
    const sitesTab = [...body.querySelectorAll('[role="tab"],button')].find(e => visible(e) && (e.getAttribute('aria-label') || e.textContent || '').replace(/\s+/g, ' ').trim() === 'Sites');
    return {
      query_images:[...body.querySelectorAll('.CbirPreview-Image')].filter(visible).map(e=>({...rect(e),has_src:Boolean(e.currentSrc||e.getAttribute('src')),naturalWidth:Number(e.naturalWidth)||0,naturalHeight:Number(e.naturalHeight)||0,complete:e.complete===true})),
      url,title:body.ownerDocument.title.slice(0,140),
      captcha:/are you a robot|unusual traffic|verify you are human|подтвердите|капч|验证码|人机验证/i.test(body.innerText),
      loading:[...body.querySelectorAll('img[alt="Loading..."]')].some(visible),
      no_results_explicit:[...body.querySelectorAll('.CbirSitesPage')].filter(visible)
        .some(e=>/No results found|Nothing found|No similar images found|No sites found|Ничего не найдено|Нет результатов/i.test(e.innerText||'')),
      sites_available:sitesPage || Boolean(sitesTab),
      sites_selected:sitesPage || sitesTab?.getAttribute('aria-selected')==='true',
      frames: [...body.querySelectorAll('.CbirPreview-CropLayerInner')].filter(visible).map(rect),
      trimmers: [...body.querySelectorAll('.CbirPreview-Trimmer')].filter(visible).map(e => ({ style: e.getAttribute('style') || '', rect: rect(e) })),
      corners: [...body.querySelectorAll('.Trimmer-Point_side_left-top,.Trimmer-Point_side_right-bottom')].filter(visible).map(e => ({ className: String(e.className), rect: rect(e) })),
    };
  }));
  return entries[0] ?? { frames: [], trimmers: [], corners: [] };
}
/**
 * Yandex full-frame scope is established by the API-built result URL
 * (crop=0;0;1;1). This is a read-only check: no crop drags, no synthetic input.
 */
async function verifyYandexFullScopeUnlocked(tab, { previous = null } = {}) {
  const before = await yandexState(tab);
  const full = yandexScopeIsFull(before);
  const pending = !finiteYandex(before) || !imageLoaded(before.query_images) || before.loading;
  return {
    full_frame_verified: full,
    before: previous?.before ?? before,
    after: before,
    drags: [],
    pending,
    read_only: true,
    reason: full ? null
      : pending ? 'scope_processing'
        : !yandexUrlCropIsFull(before.url) ? 'crop_url_not_full'
          : 'scope_not_full_without_drag',
  };
}
export async function normalizeLens(tab, options = {}) {
  const remaining = deadline(options.timeoutMs ?? 30000);
  return serialUI(tab, () => normalizeLensUnlocked(tab, {...remaining(),previous:options.previous}));
}
export async function normalizeYandex(tab, options = {}) {
  return serialUI(tab, () => verifyYandexFullScopeUnlocked(tab, { previous: options.previous }));
}
async function observeNavigation(tab) {
  const snapshot = await tab.playwright.domSnapshot();
  const text = typeof snapshot === 'string' ? snapshot : JSON.stringify(snapshot);
  // Search result titles can mention CAPTCHA; only a query probe or visible alert proves a blocker.
  if (/(?:^|\n)\s*-\s*alert\b|role=["']alert/i.test(text)) {
    const notices = await tab.playwright.getByRole('alert').evaluateAll(elements => elements.map(e => {
      const r = e.getBoundingClientRect();
      return { text: (e.innerText || '').trim().slice(0, 200), visible: r.width > 0 && r.height > 0 && getComputedStyle(e).visibility !== 'hidden' && getComputedStyle(e).display !== 'none' };
    }));
    for (const notice of notices.filter(n => n.visible && n.text)) {
      if (/captcha|verify you are human|unusual traffic|验证码|人机验证/i.test(notice.text)) throw new Error('CAPTCHA blocks image query');
      const saved = noticesByTab.get(tab) ?? [];
      if (!saved.includes(notice.text)) saved.push(notice.text);
      noticesByTab.set(tab, saved.slice(-10));
      if (/^(?:error|failure)\b|\b(?:failed|denied|forbidden|rejected|refused)\b|something went wrong|not allowed|错误[：:]|失败|拒绝|禁止|不允许/i.test(notice.text)) {
        throw new Error('Page reported an explicit query error: ' + notice.text);
      }
    }
  }
  // The observation is deliberately discarded: no full DOM transcript in records.
}
export async function collectLinks(tab, { limit = 5, engine = null } = {}) {
  const selector = engine === 'google_lens' ? '#search a' : engine === 'yandex' ? '.CbirSites-ItemTitle a' : 'a';
  const candidates = await tab.playwright.locator(selector).evaluateAll((elements, options = { limit: 50, imageSelector: '#search img' }) => {
    const results = new Map(); let inlineChars = 0;
    for (const e of elements) {
    let destination;
    try { destination = new URL(e.href); } catch { continue; }
    if (!['http:', 'https:'].includes(destination.protocol) || destination.username || destination.password || destination.href.length > 8192
      || /(^|\.)(google|yandex)\.(?:[a-z]{2,3}|(?:co|com)\.[a-z]{2})$/.test(destination.hostname)
      || /(^|\.)(gstatic|googleusercontent|googleapis|yandexusercontent|yastatic)\.(?:com|net|ru)$/.test(destination.hostname)) continue;
    if (!results.has(destination.href) && results.size >= options.limit) continue;
    const visible = node => { const r = node.getBoundingClientRect(); return r.width > 0 && r.height > 0 && getComputedStyle(node).visibility !== 'hidden' && getComputedStyle(node).display !== 'none'; };
    let card = e, image = e.querySelector?.('img');
    if (image) { const r = image.getBoundingClientRect(); if (r.width < 32 || r.height < 32) image = null; }
    // A title and its thumbnail can be separate links. Only ascend inside a
    // container whose destination links all refer to this same result.
    for (let node = e.parentElement, depth = 0; node && depth < 5; node = node.parentElement, depth++) {
      const links = [...(node.querySelectorAll?.('a[href]') || [])];
      if (links.some(link => link.href !== e.href)) break;
      const images = [...(node.querySelectorAll?.('img') || [])].filter(img => {
        const r = img.getBoundingClientRect(); return visible(img) && r.width >= 32 && r.height >= 32;
      }).sort((a, b) => b.getBoundingClientRect().width * b.getBoundingClientRect().height - a.getBoundingClientRect().width * a.getBoundingClientRect().height);
      if (images.length) { card = node; image = images[0]; }
    }
    const rect = image?.getBoundingClientRect();
    const allImages = [...(e.ownerDocument?.querySelectorAll?.(options.imageSelector) || [])];
    let thumbnail = null;
    if (image && visible(image)) {
      const src = image.currentSrc || image.getAttribute('src') || '';
      thumbnail = { alt: (image.getAttribute('alt') || '').slice(0, 500), width: image.naturalWidth || Math.round(rect.width),
        height: image.naturalHeight || Math.round(rect.height), dom_index: allImages.indexOf(image), image_selector: options.imageSelector };
      if (src.startsWith('data:') && (src.length > 700000 || inlineChars + src.length > 2 * 1024 * 1024)) thumbnail.capture_error = 'thumbnail_dom_transfer_budget';
      else if (/^data:image\/(?:png|jpeg|webp|gif);base64,/i.test(src)) { thumbnail.src = src; inlineChars += src.length; }
      else if (/^https?:\/\//i.test(src) && src.length <= 8192) thumbnail.src = src;
      else thumbnail.capture_error = 'thumbnail_source_unavailable';
    }
    if (!visible(e)) continue;
    const item = results.get(destination.href) || { url: destination.href, text: '', visible: true, result_text: '', thumbnail: null };
    item.text ||= (e.querySelector?.('h3')?.innerText || e.innerText || image?.getAttribute('alt') || '').slice(0, 500);
    item.result_text ||= (card.innerText || '').slice(0, 2000);
    if (thumbnail && (!item.thumbnail || thumbnail.width * thumbnail.height > item.thumbnail.width * item.thumbnail.height)) item.thumbnail = thumbnail;
    results.set(destination.href, item);
    }
    return [...results.values()];
  }, { limit, imageSelector: engine === 'yandex' ? '.CbirSitesPage img' : '#search img' });
  return externalLinks(candidates, limit);
}
/** Capture only thumbnail IMG elements already tied to visible result links. */
export async function captureResultThumbnails(tab, matches) {
  const captured = [];
  const deadline = Date.now() + 4000;
  const pending = [];
  for (const match of matches) {
    const thumbnail = match.thumbnail;
    if (!thumbnail?.src || !/^https?:\/\//i.test(thumbnail.src) || !Number.isSafeInteger(thumbnail.dom_index) || thumbnail.dom_index < 0) { captured.push(match); continue; }
    try {
      if (Date.now() >= deadline) throw new Error('thumbnail_capture_budget');
      const imageSelector = thumbnail.image_selector === '.CbirSitesPage img' ? '.CbirSitesPage img' : '#search img';
      const locator = tab.playwright.locator(imageSelector).nth(thumbnail.dom_index);
      const current = await locator.evaluate(img => ({ src: img.currentSrc || img.getAttribute('src') || '',
        complete: img.complete === true, width: img.naturalWidth, height: img.naturalHeight }));
      if (current.src !== thumbnail.src || !current.complete || current.width < 1 || current.height < 1) throw new Error('thumbnail_changed_or_loading');
      // downloadMedia may navigate an IMG to its resource URL in the live Edge
      // backend. Export the observed image asset instead, preserving the query.
      pending.push({ index: captured.length, src: thumbnail.src });
      captured.push({ ...match, thumbnail: { ...thumbnail } });
    } catch (error) { captured.push({ ...match, thumbnail: { ...thumbnail, capture_error: String(error?.message || error).slice(0, 120) } }); }
  }
  if (pending.length) {
    try {
      if (Date.now() >= deadline) throw new Error('thumbnail_capture_budget');
      const capability = await tab.capabilities.get('pageAssets');
      const inventory = await capability.list();
      const selected = pending.map(value => ({ ...value,
        asset: inventory.assets.find(asset => asset.kind === 'image' && asset.url === value.src) }));
      const assetIds = [...new Set(selected.filter(value => value.asset).map(value => value.asset.id))];
      if (Date.now() >= deadline) throw new Error('thumbnail_capture_budget');
      // One bounded result-page batch avoids a separate tool/network round trip per image.
      const bundle = assetIds.length ? await capability.bundle({ inventoryId: inventory.id, assetIds }) : { assets: [] };
      for (const value of selected) {
        const thumbnail = captured[value.index].thumbnail;
        const saved = value.asset && bundle.assets.find(asset => asset.id === value.asset.id && asset.kind === 'image' && asset.url === value.src);
        if (saved?.path) thumbnail.download_path = saved.path;
        else thumbnail.capture_error = value.asset ? 'thumbnail_asset_export_failed' : 'thumbnail_not_in_observed_assets';
      }
    } catch (error) {
      for (const value of pending) captured[value.index].thumbnail.capture_error = String(error?.message || error).slice(0, 120);
    }
  }
  return captured;
}
export function failureStatus(error) {
  const text = String(error?.message ?? error);
  if (/policy|safety|approval.*reject|denied.*tool|拒绝|安全策略/i.test(text)) return 'blocked_policy';
  if (/captcha|unusual traffic|verify.*human|验证码|人机验证/i.test(text)) return 'blocked_captcha';
  if (/timeout|timed out|selector deadline|超时/i.test(text) || error?.name === 'TimeoutError') return 'timeout';
  return 'upload_failed';
}

function imageLoaded(images) { const i=[...(images??[])].sort((a,b)=>b.width*b.height-a.width*a.height)[0];return !!(i&&i.has_src&&i.complete===true&&i.naturalWidth>0&&i.naturalHeight>0&&i.width>0&&i.height>0); }
function finiteLens(state) { return state.sliders.length===4&&lensCoordinates(state.sliders.map(s=>s.label)).every(p=>Number.isFinite(p.left)&&Number.isFinite(p.top)); }
function finiteYandex(state) {
  if(state.frames.length<1||state.trimmers.length!==1||state.corners.length<2)return false;
  const style=state.trimmers[0].style;
  return ['left','top','width','height'].every(key=>{const m=new RegExp('(?:^|;)\\s*'+key+'\\s*:\\s*(-?[\\d.]+)').exec(style);return m&&Number.isFinite(Number(m[1]));});
}
export async function probeImageQuery(tab,engine) {
  if(engine==='google_lens') { const state=await lensState(tab);return {state,expired:!!state.expired,loaded:imageLoaded(state.images),finite_scope:finiteLens(state),loading:!state.exact_available}; }
  if(engine==='yandex') { const state=await yandexState(tab);return {state,loaded:imageLoaded(state.query_images),finite_scope:finiteYandex(state),loading:!!state.loading}; }
  throw new Error('Unsupported image engine');
}
function reporter(engine,onProgress,record) {
  const start=Date.now();
  record.stage_timings_ms = {};
  record.progress_events = [];
  const event=async(stage,phase)=>{const elapsed=Date.now()-start, callbackStart=Date.now();if(onProgress)await onProgress({engine,stage,phase,tab_id:record.tab_id??null,elapsed_ms:elapsed});record.progress_events.push({stage,phase,elapsed_ms:elapsed,callback_ms:Date.now()-callbackStart});};
  const stage=async(name,fn)=>{await event(name,'started');const began=Date.now();try{const v=await fn();record.stage_timings_ms[name]=(record.stage_timings_ms[name]||0)+Date.now()-began;await event(name,'completed');return v;}catch(e){record.stage_timings_ms[name]=(record.stage_timings_ms[name]||0)+Date.now()-began;await event(name,'failed');throw e;}};
  return {event,stage};
}
function engineSubset(engines,options={}) {
  const selected=engines??(Object.keys(options).length?Object.keys(options):['google_lens','yandex']);
  if(!Array.isArray(selected)||new Set(selected).size!==selected.length||selected.some(e=>!Object.hasOwn(URLS,e))||Object.keys(options).some(e=>!Object.hasOwn(URLS,e)))throw new Error('Only distinct google_lens and yandex engines supported');
  return selected.filter(e=>options[e]?.enabled!==false);
}
function awaiting(record,reason) {if(reason!=='results_settling')delete record.resume.result_observation_key;Object.assign(record,{status:'awaiting_query',reason,next_action:'collect_existing_query',full_frame_verified:false});return record;}

/** Bounded current-page collection: probe once; defer future loading without waits or new submission. */
export async function finishImage(tab,engine,{limit=5,timeoutMs=12000,onProgress,previous={}}={}) {
  if(!Object.hasOwn(URLS,engine)||!Number.isInteger(limit)||limit<1||limit>100||!Number.isFinite(timeoutMs)||timeoutMs<=0||(onProgress!==undefined&&typeof onProgress!=='function'))throw new Error('Invalid collect options');
  const remaining=deadline(Math.min(timeoutMs,12000));
  const record={...previous,engine,status:'pending',submission:previous.submission??'existing_query',upload_attempted:previous.upload_attempted===true,file_selected:previous.file_selected===true,upload_verified:previous.upload_verified===true,upload_completed:previous.upload_completed===true,full_frame_verified:false,negative_search_claimed:false,matches:previous.matches??[],result_url:previous.result_url??null,tab_id:previous.tab_id??tab.id??tab.tabId??null,resume:{...(previous.resume??{})}};
  delete record.error;delete record.resume_condition;
  const {event,stage}=reporter(engine,onProgress,record);noticesByTab.set(tab,[]);
  async function probe(){remaining();const p=await probeImageQuery(tab,engine);record.result_url=p.state.url??record.result_url;record.page_title=p.state.title??null;record.query_images=engine==='google_lens'?p.state.images:p.state.query_images;if(p.state.captcha)throw new Error('CAPTCHA blocks image query');if(p.state.expired){const error=new Error('Visual query expired');error.name='QueryExpiredError';throw error;}if(p.loaded){record.upload_verified=true;record.upload_completed=true;}return p;}
  async function scopeReady(p,key) {
    if(!p.loaded){awaiting(record,'query_image_loading');return null;}if(p.loading){awaiting(record,'query_navigation_processing');return null;}
    if(!p.finite_scope&&engine==='google_lens'&&p.state.buttons.some(n=>/^Edit visual search$/i.test(n.trim()))) {
      const attemptsKey = `${key}_attempts`;
      const attempts = Number.isInteger(record.resume[attemptsKey]) ? record.resume[attemptsKey] : record.resume[key] ? 1 : 0;
      if (attempts < 4) {
        await serialUI(tab, async()=>{remaining();record.resume[key]=true;record.resume[attemptsKey]=attempts+1;await expandLens(tab,remaining);});p=await probe();
      }
      if(!p.loaded){awaiting(record,'query_image_loading');return null;}
      if(p.loading){awaiting(record,'query_navigation_processing');return null;}
    }
    if(!p.finite_scope){awaiting(record,'corner_geometry_not_ready');return null;}return p;
  }
  async function sitesReady(p) {
    if (p.loading) { awaiting(record, 'sites_processing'); return null; }
    if (p.state.sites_selected) {
      if (!p.loaded) { awaiting(record, 'query_image_loading'); return null; }
      return p;
    }
    if (!p.state.sites_available) { awaiting(record, p.loaded?'sites_processing':'query_image_loading'); return null; }
    const attempts = Number.isInteger(record.resume.sites_click_attempts) ? record.resume.sites_click_attempts : record.resume.sites_clicked ? 1 : 0;
    if (attempts >= 2) { awaiting(record, 'sites_selection_uncertain'); return null; }
    await stage('sites', () => serialUI(tab, async () => {
      remaining(); record.resume.sites_clicked = true; record.resume.sites_click_completed = false;
      record.resume.sites_click_attempts = attempts + 1;
      await tab.playwright.getByRole('tab', { name: 'Sites', exact: true }).click({ timeoutMs: Math.min(3000, remaining().timeoutMs) });
      record.resume.sites_click_completed = true;
      await observeNavigation(tab);
    }));
    p = await probe();
    if (!p.state.sites_selected || p.loading) { awaiting(record, 'sites_processing'); return null; }
    if (!p.loaded) { awaiting(record, 'query_image_loading'); return null; }
    return p;
  }
  async function navigateObservedExact(p) {
    if (typeof tab.goto !== 'function' || record.resume.exact_direct_attempted) return p;
    try { if (new URL(p.state.url).searchParams.get('udm') === '48') return p; } catch {}
    const href = await tab.playwright.getByRole('link', { name: 'Exact matches', exact: true }).getAttribute('href');
    let target;
    try { target = new URL(href, p.state.url); } catch { return p; }
    if (target.protocol !== 'https:' || !/^(?:www\.)?google\.com$/.test(target.hostname)
      || target.pathname !== '/search' || target.searchParams.get('udm') !== '48') return p;
    await stage('exact_url', () => serialUI(tab, async () => {
      remaining(); record.resume.exact_direct_attempted = true;
      await tab.goto(target.href);
      await observeNavigation(tab);
    }));
    return probe();
  }
  try {
    let p = await stage('readiness', probe);
    if (engine === 'google_lens' && p.state.safe_search_hidden) { awaiting(record, 'safe_search_hidden'); p = null; }
    if (p && engine === 'google_lens' && p.state.policy_refusal) {
      record.policy_note = 'ai_overview_refused';
      record.ai_overview_refused = true;
      const canContinue = (p.state.images || []).length > 0
        || (p.state.sliders || []).length > 0
        || (p.state.result_link_count || 0) > 0;
      if (!canContinue) {
        Object.assign(record, {
          status: 'blocked_policy',
          reason: 'lens_content_policy_refusal',
          next_action: 'no_retry_policy',
          error: 'Google Lens refused to process the image; no visual matches were exposed',
        });
        p = null;
      }
    }
    if (p && engine === 'yandex') p = await sitesReady(p);
    if (p) p = await scopeReady(p, 'expanded_initial');
    if(p) {
      if(engine==='google_lens') {
        if(p&&!p.state.exact_selected) {
          delete record.resume.result_observation_key;
          record.normalization_all=await stage('normalization_all',()=>serialUI(tab,()=>normalizeLensUnlocked(tab,{...remaining(),previous:record.normalization_all})));
          record.historical_all_scope=record.normalization_all.full_frame_verified?'verified':'not_verified';
          p=await probe();
          if(record.normalization_all.pending||!p.loaded||!p.finite_scope||!p.state.exact_available){awaiting(record,'all_scope_processing');p=null;}
          else {
            const attempts=Number.isInteger(record.resume.exact_click_attempts)?record.resume.exact_click_attempts:record.resume.exact_clicked?1:0;
            if(attempts>=3){p=await navigateObservedExact(p);}
            else {
              await stage('exact',()=>serialUI(tab, async()=>{remaining();record.resume.exact_clicked=true;record.resume.exact_click_completed=false;record.resume.exact_click_attempts=attempts+1;try { await tab.playwright.getByRole('link',{name:'Exact matches',exact:true}).click({timeoutMs:Math.min(1500,remaining().timeoutMs)}); } catch { await tab.playwright.locator('a, [role="link"]').filter({ hasText: /^完全匹配$/ }).first().click({timeoutMs:Math.min(3000,remaining().timeoutMs)}); }record.resume.exact_click_completed=true;await observeNavigation(tab);}));
              p=await probe();
              if(!p.state.exact_selected)p=await probe();
              if(!p.state.exact_selected)p=await navigateObservedExact(p);
            }
            if(!p.state.exact_selected){
              const onExactUrl = (() => { try { return new URL(p.state.url).searchParams.get('udm') === '48'; } catch { return false; } })();
              awaiting(record,onExactUrl||!p.loaded?'exact_processing':'exact_selection_uncertain');p=null;
            }
          }
        }else record.historical_all_scope=record.historical_all_scope??(record.normalization_all?.full_frame_verified?'verified':record.normalization_all?'not_verified':'not_checked');
        if(p) p=await scopeReady(p,'expanded_exact');
        if(p)record.normalization=await stage('normalized',()=>serialUI(tab,()=>normalizeLensUnlocked(tab,{...remaining(),previous:record.normalization})));
      }else record.normalization=await stage('normalized',()=>serialUI(tab,()=>verifyYandexFullScopeUnlocked(tab,{...remaining(),previous:record.normalization})));
      if(p&&record.normalization) {
        p=await probe();
        if(record.normalization.pending||!p.loaded||!p.finite_scope||p.loading){awaiting(record,'scope_processing');p=null;}
        // Lens can return to All after a crop change, even when Exact was selected
        // before the drag. Re-select Exact on the same query before collecting; never
        // treat the All page as a completed Exact query or upload the image again.
        if (p && engine === 'google_lens' && !p.state.exact_selected) {
          const exactAfterScopeAttempts = Number.isInteger(record.resume.exact_after_scope_attempts)
            ? record.resume.exact_after_scope_attempts : 0;
          if (!p.state.exact_available || !p.loaded || exactAfterScopeAttempts >= 3) {
            awaiting(record, 'exact_processing_after_scope'); p = null;
          } else {
            await stage('exact_after_scope', () => serialUI(tab, async () => {
              remaining(); record.resume.exact_after_scope_attempts = exactAfterScopeAttempts + 1;
              await tab.playwright.getByRole('link', { name: 'Exact matches', exact: true })
                .click({ timeoutMs: Math.min(3000, remaining().timeoutMs) });
              await observeNavigation(tab);
            }));
            p = await probe();
            if (!p.state.exact_selected) p = await navigateObservedExact(p);
            if (!p.state.exact_selected) { awaiting(record, 'exact_processing_after_scope'); p = null; }
          }
        }
        if (p && engine === 'yandex' && !p.state.sites_selected) { awaiting(record, 'sites_processing'); p = null; }
        if(p) {
          record.full_frame_verified=engine==='google_lens'?lensIsFull(p.state.sliders.map(s=>s.label)):yandexScopeIsFull(p.state);
          if (!record.full_frame_verified) {
            // Do not collect candidates from a partial region. Keep any earlier
            // observations for provenance, but leave this attempt unverified.
            record.status='needs_scope_verification';record.reason='scope_not_verified';record.next_action='review_scope';
          } else {
            const observed=await stage('collecting',()=>collectLinks(tab,{limit,engine}));
            if (!observed.length && !p.state.no_results_explicit) {
              delete record.resume.result_observation_key;
              awaiting(record,'results_loading_or_empty_unverified');
            } else if ((engine === 'google_lens' && observed.length === 0) || (observed.length > 0 && observed.length < limit)) {
              const key=resultObservationKey(record.result_url,observed);
              const stable=record.resume.result_observation_key===key;
              if (stable) {
                record.matches=observed;
                delete record.resume.result_observation_key;
                record.status='query_ready';record.reason=null;record.next_action=null;
              } else {
                record.resume.result_observation_key=key;
                record.matches=externalLinks([...observed,...record.matches],limit);
                awaiting(record,'results_settling');
              }
            } else {
              record.matches=observed;
              delete record.resume.result_observation_key;
              record.status='query_ready';record.reason=null;record.next_action=null;
            }
          }
        }
      }
    }
  }catch(error){if(error.name==='QueryExpiredError'){Object.assign(record,{status:'query_expired',reason:'visual_query_expired',next_action:'use_saved_results_or_manual_refresh'});}else{record.status=failureStatus(error);const message=String(error?.message??error);if(!['blocked_policy','blocked_captcha'].includes(record.status)&&/selector deadline|no_matches/i.test(message)){awaiting(record,'query_navigation_processing');}else{if(record.status==='upload_failed')record.status='query_failed';record.error=message.slice(0,500);}}}
  record.notices=noticesByTab.get(tab)??[];await event('done','started');await event('done','completed');return {record,tab};
}

async function uploadPopupPresent(tab,engine) {
  if (engine === 'yandex') {
    const entries = await tab.playwright.locator('button.CbirPanel-FileControlsButton').evaluateAll(elements =>
      elements.map(e => { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0 && getComputedStyle(e).visibility !== 'hidden' && getComputedStyle(e).display !== 'none'; })
    ).catch(() => []);
    return entries.some(Boolean);
  }
  const lensButtons = await tab.playwright.locator('button, [role="button"], span[role="button"], div[role="button"], .DV7the').evaluateAll(elements =>
    elements.some(e => {
      const text = (e.textContent || e.getAttribute('aria-label') || '').toLowerCase();
      const r = e.getBoundingClientRect();
      const visible = r.width > 0 && r.height > 0 && getComputedStyle(e).visibility !== 'hidden' && getComputedStyle(e).display !== 'none';
      return visible && (text.includes('upload a file') || text.includes('上传文件') || text.includes('选择文件') || text.includes('upload an image') || text.includes('上传图片'));
    })
  ).catch(() => false);
  return lensButtons;
}

/** Read-only proof that a failed chooser never selected a file. */
export async function inspectUnselectedUpload(tab, engine) {
  const probe = await probeImageQuery(tab, engine);
  const inputs = await tab.playwright.locator('input[type="file"]').evaluateAll(elements => elements.map(e => ({
    empty: e.value === '' && (typeof e.files?.length !== 'number' || e.files.length === 0),
  })));
  const page = new URL(probe.state.url);
  const entryPage = engine === 'yandex'
    ? page.hostname === 'yandex.com' && /^\/images\/?$/.test(page.pathname)
    : ['google.com', 'www.google.com', 'lens.google.com'].includes(page.hostname) && !/\/search\/?$/.test(page.pathname);
  return { entry_page: entryPage, popup_present: await uploadPopupPresent(tab, engine),
    file_input_present: inputs.length > 0,
    file_input_empty: inputs.length > 0 && inputs.every(input => input.empty), query_image_loaded: probe.loaded };
}

/** Default first phase. Explicit subsets submit queued engines only; own interrupted entry tabs can be reused. */
export async function submitImage(cua,{browserId,imagePath,engines,engine_options={},existingTabs={},timeoutMs=30000,onProgress}) {
  if(browserId===undefined||browserId===null||browserId===''||typeof imagePath!=='string'||!imagePath||!Number.isFinite(timeoutMs)||timeoutMs<=0||(onProgress!==undefined&&typeof onProgress!=='function'))throw new Error('Explicit browser, image and valid options required');
  const selected=engineSubset(engines,engine_options),tabs={};
  const results=await Promise.all(selected.map(async engine=>{
    const engineTimeoutMs=engine_options[engine]?.timeoutMs??timeoutMs;
    const record={engine,status:'pending',upload_attempted:false,file_selected:false,selection_performed:false,chooser_requested:false,chooser_received:false,upload_verified:false,upload_completed:false,full_frame_verified:false,negative_search_claimed:false,matches:[],result_url:null,tab_id:null};
    const {event,stage}=reporter(engine,onProgress,record);let tab;
    try{
      tab=await stage('opening',async()=>{const remaining=deadline(engineTimeoutMs);remaining();const opened=existingTabs[engine]??await cua.createBrowserTab(browserId,URLS[engine]);record.tab_id=opened.id??opened.tabId??null;record.entry_tab_reused=!!existingTabs[engine];return opened;});tabs[engine]=tab;noticesByTab.set(tab,[]);
      let existingQuery=false;
      if(record.entry_tab_reused) {
        const p=await probeImageQuery(tab,engine);record.result_url=p.state.url??null;
        if(p.state.captcha)throw new Error('CAPTCHA blocks image query');
        if(p.expired) {
          if (engine_options[engine]?.allow_expired_resubmit) {
            if (typeof tab.goto === 'function') {
              await tab.goto(URLS[engine]);
              await observeNavigation(tab);
            }
          } else {
            Object.assign(record,{status:'query_expired',reason:'visual_query_expired',next_action:'use_saved_results_or_manual_refresh'});
          }
        }
        else if((engine==='google_lens'?p.state.images:p.state.query_images)?.some(i=>i.has_src)||p.finite_scope){existingQuery=true;Object.assign(record,{status:'submission_uncertain',existing_query_detected:true,reason:'existing_query_input_unverified',next_action:'verify_existing_query_identity'});}
      }
      if(record.status!=='query_expired'&&!existingQuery) {
        const useYandexApi = engine==='yandex' && (engine_options[engine]?.adapter ?? 'ui') === 'api';
        await stage('file_selected',()=>serialUI(tab, async()=>{
          const remaining=deadline(engineTimeoutMs);
          remaining();
          record.upload_attempted=true;
          if (useYandexApi) {
            if (typeof tab.goto !== 'function') throw new Error('Yandex API adapter requires tab.goto');
            const api=await uploadYandexImage(tab,imagePath,{timeoutMs:Math.min(60000,remaining().timeoutMs)});
            Object.assign(record,{submission:'yandex_api',yandex_api:true,file_selected:true,selection_performed:true,
              upload_verified:true,upload_completed:true,cbir_id:api.cbirId,original_image_url:api.originalImageUrl,
              api_status:api.apiStatus,api_endpoint:api.endpoint,result_url:api.resultUrl,
              yandex_image:{width:api.width,height:api.height,image_id:api.imageId}});
            await tab.goto(api.resultUrl);
            record.result_url=api.resultUrl;
            await observeNavigation(tab);
            return;
          }
          const popup=await uploadPopupPresent(tab,engine);
          if(!popup){
            try {
              await tab.playwright.getByRole('button',{name:engine==='google_lens'?'Search by image':'Image search',exact:true}).click(remaining());
            } catch (error) {
              if (engine === 'google_lens') {
                const cnBtn = tab.playwright.locator('[aria-label="按图搜索"], [aria-label="按图片搜索"], [aria-label="Search by image"], button, [role="button"], div.etxtjc').filter({ hasText: /按图搜索|按图片搜索|以图搜图|Search by image/i }).first();
                await cnBtn.click(remaining()).catch(async () => {
                  const ariaBtn = tab.playwright.locator('[aria-label="按图搜索"], [aria-label="按图片搜索"], div.etxtjc').first();
                  await ariaBtn.click(remaining()).catch(() => {});
                });
              } else {
                throw error;
              }
            }
          }
          await observeNavigation(tab);
          await chooserUpload(tab,engine==='google_lens'?'upload a file':'Select file',imagePath,remaining,record);
          record.file_selected=true;record.selection_performed=true;
          await observeNavigation(tab);
        }));
        Object.assign(record,{status:'awaiting_query',reason:'submitted_query_processing',next_action:'collect_existing_query'});
      }
    }catch(error){
      const coded={YANDEX_API_CAPTCHA:'blocked_captcha',YANDEX_API_RATE_LIMIT:'blocked_upload',
        YANDEX_API_ACCESS_DENIED:'blocked_upload',YANDEX_API_TIMEOUT:'timeout'}[error?.code];
      record.status=coded??failureStatus(error);record.error=String(error?.message??error).slice(0,500);
      if(error?.code)record.error_code=error.code;
      if(error?.api_status)record.api_status=error.api_status;
    }
    record.notices=tab?noticesByTab.get(tab)??[]:[];await event('done','started');await event('done','completed');return record;
  }));return {record:{schema_version:1,input:{image_path:imagePath,submission:'original_local_file'},results},tabs};
}

/** Each existing engine gets its own budget; no shared deadline or reupload. */
export async function collectImageQueries(submitted,{limit=5,timeoutMs=12000,onProgress,engines,engine_options={}}={}) {
  if(!Array.isArray(submitted?.record?.results)||!submitted.tabs)throw new Error('Submitted records and existing tabs required');
  const selected=new Set(engineSubset(engines??submitted.record.results.map(r=>r.engine),engine_options)),results=[];
  for(const prior of submitted.record.results){
    if(!selected.has(prior.engine)||!prior.file_selected||['blocked_policy','blocked_captcha'].includes(prior.status)||prior.status==='query_ready'&&prior.full_frame_verified){results.push({...prior});continue;}
    const tab=submitted.tabs[prior.engine];if(!tab){results.push({...prior,status:'tab_unavailable',resume_condition:'Reattach and inspect existing tab_id/result_url and input identity; do not resubmit automatically.'});continue;}
    const options=engine_options[prior.engine]??{};
    const {record}=await finishImage(tab,prior.engine,{limit:options.limit??limit,timeoutMs:options.timeoutMs??timeoutMs,onProgress,previous:prior});results.push(record);
  }return {record:{schema_version:1,input:{...submitted.record.input},results},tabs:submitted.tabs};
}

/** @deprecated Initial navigation is asynchronous. Default workflow is separate submitImage and collectImageQueries calls. */
export async function searchImage(cua,options){const submitted=await submitImage(cua,options);return collectImageQueries(submitted,options);}
