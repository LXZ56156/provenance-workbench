/**
 * Cua-compatible adapter over @delicious233/codex-browser-bridge.
 *
 * Implements only the surface used by ImageSearchRunner / image_search_browser:
 * - cua.listBrowsers / getBrowser / createBrowserTab / getTab / listTabs
 * - tab.playwright.evaluate / locator / getByRole / domSnapshot / waitForEvent
 * - locator.evaluateAll / evaluate / click / waitFor / getAttribute / nth
 *
 * It drives the user's existing Edge session through the ChatGPT extension.
 * It never claims user tabs and never bypasses captcha/policy gates.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const MAX_UPLOAD_BYTES = 10 * 1024 * 1024;
const IMAGE_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.webp']);
const DETACH_RETRY = /detached while handling command|no tab|tab .*not found|target closed|execution context was destroyed|debugger unattached|unattached|cdp/i;

function sleep(ms) { return new Promise(resolve => setTimeout(resolve, ms)); }

function normalizeTabId(value) {
  if (value && typeof value === 'object') value = value.tab_id ?? value.id ?? value.tabId;
  if (typeof value === 'number') return String(value);
  const match = String(value ?? '').match(/\d{3,}/);
  return match ? match[0] : null;
}

function extensionOf(file) {
  return path.extname(file).toLowerCase();
}

function imageMagicOk(buffer) {
  if (buffer.length >= 8 && buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return true;
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return true;
  if (buffer.length >= 12 && buffer.subarray(0, 4).toString('ascii') === 'RIFF' && buffer.subarray(8, 12).toString('ascii') === 'WEBP') return true;
  return false;
}

function sha256File(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

export function stageUploadFiles(files, uploadBase, projectRoot) {
  if (!uploadBase) throw new Error('uploadBase is required');
  const base = path.resolve(uploadBase);
  const root = projectRoot ? path.resolve(projectRoot) : null;
  fs.mkdirSync(base, { recursive: true });
  const list = Array.isArray(files) ? files : [files];
  if (!list.length) throw new Error('No files to upload');
  const staged = [];
  for (const input of list) {
    if (typeof input !== 'string' || !input) throw new Error('Upload path must be a non-empty string');
    const abs = path.resolve(input);
    if (root && !abs.startsWith(root + path.sep)) throw new Error(`Upload path is outside the project root: ${abs}`);
    if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) throw new Error(`Upload file does not exist: ${abs}`);
    const bytes = fs.statSync(abs).size;
    if (bytes > MAX_UPLOAD_BYTES) throw new Error(`Upload file exceeds 10 MB: ${abs} (${bytes} bytes)`);
    const ext = extensionOf(abs);
    if (!IMAGE_EXTENSIONS.has(ext)) throw new Error(`Unsupported upload extension: ${ext}`);
    const head = fs.readFileSync(abs).subarray(0, 16);
    if (!imageMagicOk(head)) throw new Error(`Upload file is not a supported image: ${abs}`);
    const digest = sha256File(abs);
    const target = path.join(base, `${digest}${ext}`);
    if (!fs.existsSync(target) || fs.statSync(target).size !== bytes) {
      fs.copyFileSync(abs, target);
    }
    if (sha256File(target) !== digest) throw new Error(`Staged upload hash mismatch: ${target}`);
    staged.push(target);
  }
  return staged;
}

function roleResolveExpression(role, name, exact) {
  const roleJson = JSON.stringify(String(role || ''));
  const nameJson = JSON.stringify(String(name || ''));
  return `(function(){
    const norm = s => String(s || '').replace(/\\s+/g, ' ').trim().toLowerCase();
    const nameOf = el => {
      const aria = el.getAttribute('aria-label');
      if (aria) return norm(aria);
      const labelled = el.getAttribute('aria-labelledby');
      if (labelled) {
        const text = labelled.split(/\\s+/).map(id => { const n = document.getElementById(id); return n ? (n.innerText || n.textContent || '') : ''; }).join(' ');
        if (text.trim()) return norm(text);
      }
      const alt = el.getAttribute('alt'); if (alt) return norm(alt);
      const title = el.getAttribute('title'); if (title) return norm(title);
      return norm(el.innerText || el.textContent || '');
    };
    const roles = {
      button: 'button,[role="button"],input[type="button"],input[type="submit"]',
      link: 'a[href],[role="link"]',
      tab: '[role="tab"]',
      alert: '[role="alert"]',
      textbox: 'input,textarea,[contenteditable="true"],[role="textbox"]',
      heading: 'h1,h2,h3,h4,h5,h6,[role="heading"]'
    };
    const role = ${roleJson};
    const name = norm(${nameJson});
    const exact = ${exact ? 'true' : 'false'};
    const selector = roles[role] || ('[role="' + role + '"]');
    return Array.from(document.querySelectorAll(selector)).filter(el => {
      if (!${nameJson}) return true;
      const value = nameOf(el);
      return exact ? value === name : value.includes(name);
    });
  })()`;
}

function cssResolveExpression(selector) {
  return `Array.from(document.querySelectorAll(${JSON.stringify(String(selector))}))`;
}

export class BridgeLocator {
  constructor(tab, spec = {}) {
    this.tab = tab;
    this.selector = spec.selector ?? null;
    this.role = spec.role ?? null;
    this.name = spec.name ?? null;
    this.exact = !!spec.exact;
    this.index = Number.isInteger(spec.index) ? spec.index : null;
  }

  #baseExpression() {
    if (this.selector !== null) return cssResolveExpression(this.selector);
    return roleResolveExpression(this.role, this.name, this.exact);
  }

  #resolveExpression() {
    const base = this.#baseExpression();
    if (this.index === null) return base;
    return `(function(){ const all = ${base}; const i = ${this.index}; const j = i < 0 ? all.length + i : i; return j >= 0 && j < all.length ? [all[j]] : []; })()`;
  }

  nth(index) {
    return new BridgeLocator(this.tab, {
      selector: this.selector, role: this.role, name: this.name, exact: this.exact, index,
    });
  }

  first() { return this.nth(0); }
  last() { return this.nth(-1); }

  async #evaluateJson(expression) {
    const raw = await this.tab.evaluateRaw(expression);
    if (typeof raw === 'string') {
      try { return JSON.parse(raw); } catch { return raw; }
    }
    return raw;
  }

  async evaluateAll(fn, arg) {
    if (typeof fn !== 'function') throw new Error('evaluateAll requires a function');
    const argJson = arg === undefined ? 'undefined' : JSON.stringify(arg);
    const expression = `(function(){
      const els = ${this.#resolveExpression()};
      const result = (${fn.toString()})(els, ${argJson});
      if (result && typeof result.then === 'function') throw new Error('async evaluateAll is not supported by the bridge adapter');
      return JSON.stringify(result === undefined ? null : result);
    })()`;
    return this.#evaluateJson(expression);
  }

  async evaluate(fn, arg) {
    if (typeof fn !== 'function') throw new Error('evaluate requires a function');
    const argJson = arg === undefined ? 'undefined' : JSON.stringify(arg);
    const expression = `(function(){
      const els = ${this.#resolveExpression()};
      const el = els[0];
      if (!el) return JSON.stringify(null);
      const result = (${fn.toString()})(el, ${argJson});
      if (result && typeof result.then === 'function') throw new Error('async evaluate is not supported by the bridge adapter');
      return JSON.stringify(result === undefined ? null : result);
    })()`;
    return this.#evaluateJson(expression);
  }

  async count() {
    const expression = `(${this.#resolveExpression()}).length`;
    const raw = await this.tab.evaluateRaw(expression);
    return Number(raw) || 0;
  }

  async getAttribute(name) {
    const expression = `(function(){ const els = ${this.#resolveExpression()}; const el = els[0]; return el ? el.getAttribute(${JSON.stringify(String(name))}) : null; })()`;
    return this.tab.evaluateRaw(expression);
  }

  async textContent() {
    return this.evaluate(el => (el.innerText || el.textContent || '').trim());
  }

  async isVisible() {
    return this.evaluate(el => {
      const rect = el.getBoundingClientRect();
      const style = getComputedStyle(el);
      return rect.width > 0 && rect.height > 0 && style.visibility !== 'hidden' && style.display !== 'none';
    });
  }

  async boundingBox() {
    return this.evaluate(el => {
      const rect = el.getBoundingClientRect();
      return { x: rect.x, y: rect.y, width: rect.width, height: rect.height };
    });
  }

  async waitFor({ state = 'visible', timeoutMs = 8000 } = {}) {
    const deadline = Date.now() + Math.max(100, Number(timeoutMs) || 8000);
    const attachedOnly = state === 'attached' || state === 'present';
    const expression = `(function(){
      const els = ${this.#resolveExpression()};
      if (!els.length) return false;
      if (${attachedOnly ? 'true' : 'false'}) return true;
      const el = els[0];
      const rect = el.getBoundingClientRect();
      const style = getComputedStyle(el);
      return rect.width > 0 && rect.height > 0 && style.visibility !== 'hidden' && style.display !== 'none';
    })()`;
    while (Date.now() < deadline) {
      try {
        const value = await this.tab.evaluateRaw(expression);
        if (value === true || value === 'true') return true;
      } catch { /* keep polling through navigation */ }
      await sleep(180);
    }
    return false;
  }

  #looksLikeUploadControl() {
    const name = String(this.name || '').toLowerCase();
    const selector = String(this.selector || '').toLowerCase();
    return (this.role === 'button' && (name.includes('upload') || name.includes('select file')))
      || selector.includes('filecontrols')
      || selector.includes('input[type="file"]')
      || selector.includes("input[type='file']");
  }

  async click(options = {}) {
    if (this.tab._pendingFileChooser && this.#looksLikeUploadControl()) {
      this.tab._lastUploadClickSkipped = true;
      return { skipped: true, reason: 'filechooser_pending' };
    }
    if (this.selector !== null && this.index === null) {
      try {
        const result = await this.tab.cua.client.callTool('codex_click', {
          tab_id: this.tab.id, selector: this.selector,
        });
        await sleep(120);
        return result;
      } catch { /* fall through to a DOM click */ }
    }
    if (this.role) {
      try {
        const found = await this.tab.cua.client.callTool('codex_find_element', {
          tab_id: this.tab.id, role: this.role, name: this.name || undefined, max_results: 10,
        });
        const list = Array.isArray(found) ? found : [];
        const index = this.index === null || this.index < 0 ? (this.index === -1 ? list.length - 1 : 0) : this.index;
        const node = list[index];
        if (node?.node_id !== undefined) {
          const result = await this.tab.cua.client.callTool('codex_dom_click', {
            tab_id: this.tab.id, node_id: String(node.node_id),
          });
          await sleep(120);
          return result;
        }
      } catch { /* fall through to a DOM click */ }
    }
    const result = await this.evaluate(el => { el.click(); return true; });
    await sleep(120);
    return result;
  }

  async fill(value) {
    return this.evaluate((el, next) => {
      el.focus();
      el.value = next;
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      return true;
    }, value);
  }

  async press(key) {
    return this.evaluate((el, next) => {
      el.focus();
      el.dispatchEvent(new KeyboardEvent('keydown', { key: next, bubbles: true }));
      el.dispatchEvent(new KeyboardEvent('keyup', { key: next, bubbles: true }));
      return true;
    }, key);
  }
}

export class BridgeFileChooser {
  constructor(tab, { timeoutMs = 8000 } = {}) {
    this.tab = tab;
    this.timeoutMs = timeoutMs;
  }

  async setFiles(files, _options) {
    const staged = stageUploadFiles(files, this.tab.cua.uploadBase, this.tab.cua.root);
    const marker = `cua-upload-${crypto.randomBytes(6).toString('hex')}`;
    const markerAttr = 'data-cua-upload-target';
    const deadline = Date.now() + Math.max(1000, this.timeoutMs);
    let selector = null;
    while (Date.now() < deadline) {
      const found = await this.tab.evaluateRaw(`(function(){
        const inputs = Array.from(document.querySelectorAll('input[type="file"]'));
        const pick = inputs.find(i => i.name === 'encoded_image')
          || inputs.find(i => /image/i.test(i.accept || ''))
          || inputs[0];
        if (!pick) return null;
        pick.setAttribute(${JSON.stringify(markerAttr)}, ${JSON.stringify(marker)});
        return 'input[' + ${JSON.stringify(markerAttr)} + '="' + ${JSON.stringify(marker)} + '"]';
      })()`);
      if (found) { selector = found; break; }
      await sleep(180);
    }
    if (!selector) {
      this.tab._pendingFileChooser = null;
      throw new Error('No file input appeared for the image upload');
    }
    try {
      let uploaded;
      try {
        uploaded = await this.tab.cua.client.callTool('codex_file_input', {
          tab_id: this.tab.id, selector, files: staged,
        });
        const text = typeof uploaded === 'string' ? uploaded : JSON.stringify(uploaded);
        if (!/uploaded/i.test(text)) throw new Error(`Bridge file input did not confirm upload: ${text.slice(0, 300)}`);
      } catch (bridgeError) {
        if (/Not allowed|executeCdp|BRIDGE_TOOL_ERROR/i.test(String(bridgeError?.message || bridgeError))) {
          const filePayloads = staged.map(filePath => {
            const ext = extensionOf(filePath);
            const mime = ext === '.png' ? 'image/png' : ext === '.webp' ? 'image/webp' : 'image/jpeg';
            return {
              name: path.basename(filePath),
              type: mime,
              base64: fs.readFileSync(filePath).toString('base64'),
              lastModified: fs.statSync(filePath).mtimeMs,
            };
          });
          const injected = await this.tab.evaluate((targetSelector, items) => {
            const input = document.querySelector(targetSelector);
            if (!input) return false;
            const dt = new DataTransfer();
            for (const item of items) {
              const binary = atob(item.base64);
              const bytes = new Uint8Array(binary.length);
              for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
              const blob = new Blob([bytes], { type: item.type });
              dt.items.add(new File([blob], item.name, { type: item.type, lastModified: item.lastModified }));
            }
            input.files = dt.files;
            input.dispatchEvent(new Event('change', { bubbles: true }));
            input.dispatchEvent(new Event('input', { bubbles: true }));
            return input.files.length === items.length;
          }, selector, filePayloads);
          if (!injected) throw new Error('DataTransfer file injection failed: target input not found or files not set');
          uploaded = `Uploaded ${staged.length} file(s) to ${selector} via DataTransfer fallback`;
        } else {
          throw bridgeError;
        }
      }
      return { uploaded: true, selector, files: staged };
    } finally {
      this.tab._pendingFileChooser = null;
      try {
        await this.tab.evaluateRaw(`(function(){ const el = document.querySelector(${JSON.stringify(selector)}); if (el) el.removeAttribute(${JSON.stringify(markerAttr)}); return true; })()`);
      } catch {}
    }
  }
}

export class BridgeTab {
  constructor(cua, id) {
    this.cua = cua;
    this.id = String(id);
    this._pendingFileChooser = null;
    this._lastUploadClickSkipped = false;
    const tab = this;
    this.playwright = {
      evaluate: (fn, arg) => tab.evaluate(fn, arg),
      locator: selector => new BridgeLocator(tab, { selector }),
      getByRole: (role, options = {}) => new BridgeLocator(tab, { role, name: options.name, exact: !!options.exact }),
      domSnapshot: () => tab.domSnapshot(),
      waitForEvent: (event, options = {}) => tab.waitForEvent(event, options),
    };
  }

  async evaluateRaw(expression) {
    const deadline = Date.now() + 20000;
    let lastError = null;
    for (let attempt = 0; attempt < 4; attempt++) {
      try {
        const response = await this.cua.client.callTool('codex_evaluate', {
          tab_id: this.id, expression,
        }, 30000);
        if (response && typeof response === 'object' && response.result && Object.hasOwn(response.result, 'value')) {
          return response.result.value;
        }
        return response;
      } catch (error) {
        lastError = error;
        if (!DETACH_RETRY.test(String(error?.message || error)) || Date.now() >= deadline) break;
        await sleep(250 + attempt * 250);
      }
    }
    throw lastError;
  }

  async evaluate(fn, ...args) {
    if (typeof fn !== 'function') throw new Error('evaluate requires a function');
    const argJson = args.length
      ? args.map(arg => arg === undefined ? 'undefined' : JSON.stringify(arg)).join(', ')
      : '';
    const expression = `(function(){
      const result = (${fn.toString()})(${argJson});
      if (result && typeof result.then === 'function') throw new Error('async evaluate is not supported by the bridge adapter');
      return JSON.stringify(result === undefined ? null : result);
    })()`;
    const raw = await this.evaluateRaw(expression);
    if (typeof raw === 'string') {
      try { return JSON.parse(raw); } catch { return raw; }
    }
    return raw;
  }

  async domSnapshot() {
    return this.cua.client.callTool('codex_dom_snapshot', { tab_id: this.id });
  }

  async waitForEvent(event, options = {}) {
    if (event !== 'filechooser') throw new Error(`Unsupported bridge tab event: ${event}`);
    const chooser = new BridgeFileChooser(this, { timeoutMs: options.timeoutMs ?? 8000 });
    this._pendingFileChooser = chooser;
    return Promise.resolve(chooser);
  }

  async click(point) {
    if (Array.isArray(point) && point.length >= 2) {
      return this.evaluate(({ x, y }) => {
        const el = document.elementFromPoint(x, y);
        if (!el) return false;
        el.click();
        return true;
      }, { x: Number(point[0]), y: Number(point[1]) });
    }
    if (point && typeof point === 'object' && Number.isFinite(point.x) && Number.isFinite(point.y)) {
      return this.click([point.x, point.y]);
    }
    throw new Error('BridgeTab.click expects a point');
  }

  async drag(from, to) {
    return this.evaluate(({ from, to }) => {
      const start = document.elementFromPoint(from[0], from[1]);
      if (!start) return false;
      const base = {
        bubbles: true, cancelable: true, clientX: from[0], clientY: from[1],
        buttons: 1, pointerId: 1, pointerType: 'mouse', isPrimary: true,
      };
      start.dispatchEvent(new PointerEvent('pointerdown', base));
      start.dispatchEvent(new MouseEvent('mousedown', base));
      const move = { ...base, clientX: to[0], clientY: to[1] };
      document.dispatchEvent(new PointerEvent('pointermove', move));
      document.dispatchEvent(new MouseEvent('mousemove', move));
      document.dispatchEvent(new PointerEvent('pointerup', { ...move, buttons: 0 }));
      document.dispatchEvent(new MouseEvent('mouseup', { ...move, buttons: 0 }));
      return true;
    }, { from, to });
  }

  async goto(url) {
    return this.cua.client.callTool('codex_nav_and_wait', { tab_id: this.id, url, timeout_ms: 30000 }, 45000);
  }

  async reload() {
    return this.cua.client.callTool('codex_reload', { tab_id: this.id });
  }

  async getScreenshot() {
    return this.cua.client.callTool('codex_screenshot', { tab_id: this.id });
  }

  async close() {
    return this.cua.client.callTool('codex_close_tab', { tab_id: this.id });
  }
}

export class CodexBridgeCua {
  constructor({ client, root, uploadBase }) {
    if (!client) throw new Error('client is required');
    this.client = client;
    this.root = path.resolve(root || process.cwd());
    this.uploadBase = path.resolve(uploadBase || path.join(this.root, 'runs', 'image-search-bridge-uploads'));
    this.browserId = 'codex-edge';
    this.tabs = new Map();
    this.createdTabs = new Set();
  }

  async listBrowsers() {
    const info = await this.client.callTool('codex_get_info');
    return [{
      id: this.browserId,
      family: 'edge',
      type: 'extension',
      name: info?.name || 'Edge',
      version: info?.version || info?.bridge?.bridgeVersion || null,
    }];
  }

  async getBrowser({ id } = {}) {
    return {
      id: id || this.browserId,
      capabilities: new Map([['viewport', { set: async () => {} }]]),
    };
  }

  async listTabs() {
    const tabs = await this.client.callTool('codex_list_tabs');
    const list = Array.isArray(tabs) ? tabs : (Array.isArray(tabs?.tabs) ? tabs.tabs : []);
    return list.map(tab => ({
      id: String(tab.id ?? tab.tab_id ?? tab.tabId ?? ''),
      url: tab.url || null,
      title: tab.title || null,
    })).filter(tab => tab.id);
  }

  async createBrowserTab(_browserId, url) {
    const created = await this.client.callTool('codex_create_tab');
    const id = normalizeTabId(created);
    if (!id) throw new Error(`Could not parse created tab id: ${JSON.stringify(created).slice(0, 200)}`);
    this.createdTabs.add(id);
    try {
      let lastError = null;
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          await this.client.callTool('codex_nav_and_wait', { tab_id: id, url, timeout_ms: 30000 }, 45000);
          lastError = null;
          break;
        } catch (error) {
          lastError = error;
          if (!DETACH_RETRY.test(String(error?.message || error)) || attempt === 2) break;
          await sleep(500 + attempt * 500);
        }
      }
      if (lastError) throw lastError;
    } catch (error) {
      try { await this.client.callTool('codex_close_tab', { tab_id: id }); } catch {}
      this.createdTabs.delete(id);
      throw error;
    }
    const tab = new BridgeTab(this, id);
    this.tabs.set(id, tab);
    return tab;
  }

  async closeAllTabs() {
    const results = [];
    for (const id of [...this.createdTabs]) {
      try {
        results.push({ id, result: await this.client.callTool('codex_close_tab', { tab_id: id }) });
      } catch (error) {
        results.push({ id, error: String(error?.message || error) });
      }
      this.createdTabs.delete(id);
      this.tabs.delete(id);
    }
    return results;
  }

  async getTab(id) {
    const key = String(id);
    if (!this.tabs.has(key)) this.tabs.set(key, new BridgeTab(this, key));
    return this.tabs.get(key);
  }
}
