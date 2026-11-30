/** Persistent coordinator for the existing Edge/Cua image-search adapter. */
import crypto from 'node:crypto';
import path from 'node:path';
import { ImageSearchJobs } from './lib/image-search-jobs.mjs';
import { materializeResultThumbnails, writeImageSearchResultReport } from './lib/image-search-assets.mjs';
import { ImageSearchSlots } from './lib/image-search-slots.mjs';
import * as browserAdapter from './image_search_browser.mjs';

// Ordinary work in independent tabs may overlap. Only a Yandex viewport resize
// needs an exclusive browser gate because the viewport belongs to the window.
const browserGates = new WeakMap();

function createBrowserGate() {
  const queue = [];
  let readers = 0, writer = false;
  const drain = () => {
    if (writer || !queue.length) return;
    if (queue[0].mode === 'exclusive') {
      if (readers) return;
      writer = true;
      const request = queue.shift();
      request.resolve(() => { writer = false; drain(); });
      return;
    }
    while (queue.length && queue[0].mode === 'shared' && !writer) {
      readers++;
      const request = queue.shift();
      request.resolve(() => { readers--; drain(); });
    }
  };
  const run = async (mode, action) => {
    const release = await new Promise(resolve => { queue.push({ mode, resolve }); drain(); });
    try { return await action(); } finally { release(); }
  };
  return { shared: action => run('shared', action), exclusive: action => run('exclusive', action) };
}

function gateFor(cua, browserId) {
  let browsers = browserGates.get(cua);
  if (!browsers) { browsers = new Map(); browserGates.set(cua, browsers); }
  const key = String(browserId);
  if (!browsers.has(key)) browsers.set(key, createBrowserGate());
  return browsers.get(key);
}

function cursorOf(record) {
  const cursor = {};
  if (record.resume) cursor.resume = record.resume;
  if (record.historical_all_scope) cursor.historical_all_scope = record.historical_all_scope;
  for (const key of ['normalization', 'normalization_all']) {
    if (record[key]?.drags) cursor[key] = { drags: record[key].drags.map(({ corner }) => ({ corner })) };
  }
  return cursor;
}
const blocked = status => ({ blocked_policy: 'blocked_policy', blocked_captcha: 'blocked_captcha',
  query_expired: 'query_expired', tab_unavailable: 'tab_unavailable' })[status];

export class ImageSearchRunner {
  static async fromExistingEdge(options) {
    if (typeof options.cua?.listBrowsers !== 'function') throw new Error('Current browser discovery is unavailable');
    const browsers = await options.cua.listBrowsers({ emit: false });
    const edges = browsers.filter(b => b.family === 'edge' && b.type === 'extension');
    const selected = options.browserId ? edges.filter(b => String(b.id) === String(options.browserId)) : edges;
    if (selected.length !== 1) throw new Error('Discover one current Edge extension browser; stale or ambiguous browser IDs are not usable');
    return new ImageSearchRunner({ ...options, browserId: selected[0].id }).init();
  }
  constructor({ root, cua, browserId, worker = 'coordinator', run = 'image-search', adapter = browserAdapter,
    yandexAdapter = 'api', slotWaitMs = 0, engineLimit = 20 }) {
    this.root = path.resolve(root); this.cua = cua; this.browserId = browserId;
    this.worker = worker; this.run = run; this.adapter = adapter;
    if (!['api', 'ui'].includes(yandexAdapter)) throw new Error('yandexAdapter must be api or ui');
    if (!Number.isSafeInteger(slotWaitMs) || slotWaitMs < 0 || slotWaitMs > 300000) throw new Error('slotWaitMs must be 0–300000');
    if (!Number.isSafeInteger(engineLimit) || engineLimit < 1 || engineLimit > 20) throw new Error('engineLimit must be 1–20');
    this.yandexAdapter = yandexAdapter;
    this.engineLimit = engineLimit;
    this.slotWaitMs = slotWaitMs;
    this.tabs = new Map();
  }
  async init() {
    this.jobs = await new ImageSearchJobs(this.root).init();
    this.slots = await new ImageSearchSlots(this.jobs.store,
      'runs/image-search-browser-coordination/browser-slots.json', { maxEngineJobs: this.engineLimit }).init();
    return this;
  }
  requireBrowser() {
    if (!this.cua || !this.browserId) throw new Error('Discover and supply the existing Edge browser ID before browser work');
  }
  async tab(id) {
    const key = String(id);
    if (this.tabs.has(key)) return this.tabs.get(key);
    // A bridge tab handle can be constructed for any ID, including a tab left
    // over from a previous browser session. Verify the ID is live in the
    // current session before attaching, otherwise collection fails only after
    // an opaque CDP error or loops on the same dead tab.
    if (typeof this.cua?.listTabs === 'function') {
      const live = await this.cua.listTabs({ browser: this.browserId, emit: false });
      if (!live.some(item => String(item.id) === key)) throw new Error(`tab_unavailable:${key}`);
    }
    this.tabs.set(key, await this.cua.getTab(key, { browser: this.browserId }));
    return this.tabs.get(key);
  }
  async browserExclusive(action) {
    if (!this.cua || typeof this.cua !== 'object') return action();
    return gateFor(this.cua, this.browserId).exclusive(action);
  }
  async browserShared(action) {
    if (!this.cua || typeof this.cua !== 'object') return action();
    return gateFor(this.cua, this.browserId).shared(action);
  }
  async acquireSearchSlot(id, engines = []) {
    const deadline = Date.now() + this.slotWaitMs;
    for (;;) {
      let slot = await this.slots.tryAcquire(id, { run: this.run, worker: this.worker }, { engines });
      if (!slot.acquired) {
        await this.reapSettledSearchSlots();
        slot = await this.slots.tryAcquire(id, { run: this.run, worker: this.worker }, { engines });
      }
      if (slot.acquired) return slot;
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        const error = new Error(`Project-wide image-search capacity is full (${slot.active}/${slot.limit})`);
        error.code = 'IMAGE_SEARCH_SLOTS_FULL';
        error.active = slot.active; error.limit = slot.limit;
        throw error;
      }
      await new Promise(resolve => setTimeout(resolve, Math.min(1000, remaining)));
    }
  }
  async releaseSearchSlotIfSettled(id, cleanup = []) {
    const job = await this.jobs.get(id);
    const terminal = new Set(['ready', 'query_complete_no_links', 'query_expired', 'tab_unavailable', 'blocked_policy', 'queued']);
    const tabIds = Object.values(job.engines || {}).map(record => record.tab_id).filter(Boolean).map(String);
    const verifiedGone = new Set(cleanup.filter(item => item.verified_gone === true).map(item => String(item.tab_id)));
    const settled = Object.values(job.engines || {}).every(record => terminal.has(record.status));
    if (typeof this.cua?.listTabs === 'function') {
      const live = await this.cua.listTabs({ browser: this.browserId, emit: false });
      if (live.some(tab => tabIds.includes(String(tab.id)))) return false;
      // A slot represents a live browser tab. If every tab recorded by this
      // job is gone, no future collection can use it, even when an engine is
      // still awaiting_query; release the capacity without claiming success.
      if (tabIds.length || settled) {
        await this.slots.release(id);
        return true;
      }
      return false;
    }
    if (tabIds.some(tabId => !verifiedGone.has(tabId))) return false;
    if (!settled && !tabIds.length) return false;
    await this.slots.release(id);
    return true;
  }
  async reapSettledSearchSlots() {
    if (typeof this.cua?.listTabs !== 'function') return;
    const ids = await this.slots.active();
    for (const id of ids) {
      try { await this.releaseSearchSlotIfSettled(id); } catch { /* Keep uncertain slots occupied. */ }
    }
  }
  async withScopeViewport(tab, engine, action) {
    if (engine !== 'yandex' || typeof this.cua?.getBrowser !== 'function'
      || typeof this.adapter.probeImageQuery !== 'function' || typeof tab.playwright?.evaluate !== 'function') {
      return this.browserShared(action);
    }
    let needsResize = false;
    const result = await this.browserShared(async () => {
      const probe = await this.adapter.probeImageQuery(tab, engine);
      const size = probe.loaded && probe.finite_scope
        ? await tab.playwright.evaluate(() => ({ width: innerWidth, height: innerHeight })) : null;
      const frame = probe.state?.frames?.[0];
      needsResize = !!frame && size?.height < 900 && frame.y + frame.height > size.height - 48;
      return needsResize ? undefined : action();
    });
    if (!needsResize) return result;
    return this.browserExclusive(() => this.withScopeViewportUnlocked(tab, engine, action));
  }
  async withScopeViewportUnlocked(tab, engine, action) {
    let viewport;
    if (engine === 'yandex' && typeof this.cua?.getBrowser === 'function'
      && typeof this.adapter.probeImageQuery === 'function' && typeof tab.playwright?.evaluate === 'function') {
      const probe = await this.adapter.probeImageQuery(tab, engine);
      if (probe.loaded && probe.finite_scope) {
        const size = await tab.playwright.evaluate(() => ({ width: innerWidth, height: innerHeight }));
        const frame = probe.state.frames?.[0];
        if (frame && size.height < 900 && frame.y + frame.height > size.height - 48) {
          viewport = await (await this.cua.getBrowser({ id: this.browserId })).capabilities.get('viewport');
          await viewport.set({ width: size.width, height: 1000 });
        }
      }
    }
    let result, actionError;
    try { result = await action(); } catch (error) { actionError = error; }
    try { await viewport?.reset(); }
    catch (error) {
      if (!actionError) throw error;
      if (actionError && typeof actionError === 'object') actionError.viewport_cleanup_error = String(error?.message ?? error).slice(0, 200);
    }
    if (actionError) throw actionError;
    return result;
  }
  async artifact(job, stage, record) {
    const target = await this.jobs.store.safe(path.join('runs', this.run, 'workers', this.worker, `${job.id}-${stage}.json`));
    const text = JSON.stringify(record, null, 2) + '\n';
    if (await this.jobs.store.bytes(target) !== text) await this.jobs.store.atomic(target, text);
  }
  async leased(id, fn) {
    const leaseStarted = Date.now();
    const acquired = await this.jobs.claim(id, { worker: this.worker, run: this.run });
    if (acquired.cached) return { job_id: id, cached: true, plan: await this.jobs.plan(id), job: acquired.job };
    let current = acquired.job;
    const token = current.lease.token;
    const guard = () => ({ revision: current.revision, token, worker: this.worker });
    const context = {
      claim_elapsed_ms: Date.now() - leaseStarted,
      current: () => current,
      progress: async (engine, patch) => { current = await this.jobs.progress(id, engine, patch, guard()); return current; },
      results: async records => { current = await this.jobs.commitResults(id, records, guard()); return current; },
      requeueUnselected: async (engine, evidence) => { current = await this.jobs.requeueUnselected(id, engine, evidence, guard()); return current; },
      requeueUnsubmitted: async (engines, evidence) => { current = await this.jobs.requeueUnsubmitted(id, engines, evidence, guard()); return current; },
    };
    let result;
    try { result = await fn(context); return result; }
    finally {
      const releaseStarted = Date.now();
      // Read the latest revision because browser progress callbacks may have committed.
      const latest = await this.jobs.get(id);
      if (latest.lease?.token === token && Date.parse(latest.lease.expires_at) > Date.now()) {
        current = latest; await this.jobs.release(id, guard());
      }
      if (result && typeof result === 'object') result.lease_timings_ms = { claim: context.claim_elapsed_ms,
        release: Date.now() - releaseStarted, total: Date.now() - leaseStarted };
    }
  }
  async submit(metadata, { skipEngines = [] } = {}) {
    if (!Array.isArray(skipEngines) || skipEngines.some(engine => !['google_lens','yandex'].includes(engine))) throw new Error('Invalid skipped engines');
    const skipped = new Set(skipEngines);
    const operationStarted = Date.now();
    const created = await this.jobs.create(metadata, { run: this.run, worker: this.worker });
    const jobPrepareMs = Date.now() - operationStarted;
    if (created.cached) {
      await this.releaseSearchSlotIfSettled(created.job.id);
      return { job_id: created.job.id, cached: true, job: created.job, plan: await this.jobs.plan(created.job.id) };
    }
    const result = await this.leased(created.job.id, async context => {
      const plan = await this.jobs.plan(created.job.id);
      const selected = plan.engines.filter(e => e.action === 'submit_once' && !skipped.has(e.engine)).map(e => e.engine);
      if (!selected.length) {
        await this.releaseSearchSlotIfSettled(plan.job_id);
        return { job_id: plan.job_id, cached: false, plan };
      }
      this.requireBrowser();
      await this.acquireSearchSlot(plan.job_id, selected);
      const attempts = Object.fromEntries(selected.map(engine => [engine, context.current().engines[engine].attempt_id || crypto.randomUUID()]));
      const existingTabs = {};
      for (const engine of selected) {
        const saved = context.current().engines[engine];
        if (saved.tab_id) {
          try { existingTabs[engine] = await this.tab(saved.tab_id); }
          catch {
            await context.progress(engine, { tab_id: null, attempt_id: null, status: 'queued' });
          }
        }
      }
      const available = selected.filter(engine => context.current().engines[engine].status === 'queued');
      if (!available.length) {
        await this.releaseSearchSlotIfSettled(plan.job_id);
        return { job_id: plan.job_id, cached: false, plan: await this.jobs.plan(plan.job_id) };
      }
      let eventTail = Promise.resolve();
      const onProgress = event => {
        eventTail = eventTail.then(async () => {
          if (event.stage === 'opening' && event.phase === 'completed') {
            if (!event.tab_id) throw new Error('Opened tab must be persisted before file selection');
            await context.progress(event.engine, { tab_id: event.tab_id, attempt_id: attempts[event.engine] });
          }
          if (event.stage === 'file_selected' && event.phase === 'started') {
            await context.progress(event.engine, { status: 'submitting' });
          }
          if (event.stage === 'file_selected' && event.phase === 'completed') {
            await context.progress(event.engine, { status: 'awaiting_query' });
          }
        });
        return eventTail;
      };
      let submitted;
      const browserStarted = Date.now();
      try {
        submitted = await this.browserShared(() => this.adapter.submitImage(this.cua, { browserId: this.browserId,
          imagePath: path.resolve(this.root, created.job.input.path), engines: available, existingTabs, onProgress,
          engine_options: { yandex: { adapter: this.yandexAdapter } } }));
      } catch (error) {
        await eventTail.catch(() => {});
        await this.artifact(context.current(), 'submission-interrupted', {
          input: context.current().input,
          error: String(error?.message ?? error).slice(0, 300),
          engines: Object.fromEntries(available.map(engine => {
            const saved = context.current().engines[engine];
            return [engine, { status: saved.status, tab_id: saved.tab_id,
              attempt_id: saved.attempt_id, file_selection_confirmed: saved.status === 'awaiting_query' }];
          })),
        });
        throw error;
      }
      await eventTail;
      for (const tab of Object.values(submitted.tabs)) if (tab) this.tabs.set(tab.id, tab);
      for (const record of submitted.record.results) {
        const status = (record.reason === 'existing_query_input_unverified' ? 'needs_input_verification' : blocked(record.status)) || (record.file_selected ? 'awaiting_query' :
          context.current().engines[record.engine].status === 'submitting' ? 'submission_uncertain' : 'blocked_upload');
        await context.progress(record.engine, { status });
        if (status === 'awaiting_query') await submitted.tabs[record.engine]?.markHandoff?.();
      }
      submitted.record.input = context.current().input;
      submitted.record.runner_timings_ms = { job_prepare: jobPrepareMs, lease_acquire: context.claim_elapsed_ms,
        browser_submit: Date.now() - browserStarted };
      await this.artifact(context.current(), 'submitted', submitted.record);
      return { job_id: plan.job_id, cached: false, plan: await this.jobs.plan(plan.job_id), record: submitted.record };
    });
    result.timings_ms = { job_prepare: jobPrepareMs, lease: result.lease_timings_ms,
      browser_submit: result.record?.runner_timings_ms?.browser_submit || 0, total: Date.now() - operationStarted };
    if (result.record) {
      result.record.runner_timings_ms = result.timings_ms;
      await this.artifact(await this.jobs.get(result.job_id), 'submitted', result.record);
    }
    return result;
  }
  async collect(id, { verifyScope = false, refreshEmpty = false, skipEngines = [], timeoutMs = 12000, resultLimit = 50 } = {}) {
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 100 || timeoutMs > 12000) throw new Error('Invalid collection timeout');
    if (!Number.isSafeInteger(resultLimit) || resultLimit < 1 || resultLimit > 100) throw new Error('Invalid result limit');
    return this.leased(id, async context => {
      const plan = await this.jobs.plan(id);
      const skipped = new Set(skipEngines);
      const selected = plan.engines.filter(e => !skipped.has(e.engine) && (['collect_existing_query', 'recover_existing_query'].includes(e.action)
        || (verifyScope && e.action === 'verify_scope') || (refreshEmpty && e.status === 'query_complete_no_links')));
      if (!selected.length) {
        await this.releaseSearchSlotIfSettled(id);
        return { job_id: id, cached: plan.cached, plan, job: context.current() };
      }
      this.requireBrowser();
      await this.acquireSearchSlot(id, selected.map(item => item.engine));
      const records = [];
      const tabCleanup = [];
      const terminalStatuses = new Set(['ready', 'query_complete_no_links', 'query_expired', 'blocked_policy']);
      const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
      const tabGone = async tabId => {
        if (typeof this.cua.listTabs === 'function') {
          const live = await this.cua.listTabs({ browser: this.browserId, emit: false });
          return !live.some(item => String(item.id) === tabId);
        }
        try { await this.cua.getTab(tabId, { browser: this.browserId }); return false; }
        catch { return true; }
      };
      const waitUntilTabGone = async tabId => {
        for (let check = 0; check < 3; check++) {
          if (check) await delay(check * 75);
          try { if (await tabGone(tabId)) return true; }
          catch { /* A transient inventory error gets one more bounded check. */ }
        }
        return false;
      };
      const closeTerminalTab = async (engine, saved, tab) => {
        const current = context.current();
        const status = current.engines?.[engine]?.status;
        const tabId = String(saved.tab_id || '');
        // This live Runner owns tabs created by its exact run/worker; a reused
        // source frame may live under reports/ rather than runs/. The offline
        // orphan cleaner keeps the stricter runs/ path check because it has no
        // live Runner handle to establish ownership.
        const taskOwned = current.created_by?.run === this.run && current.created_by?.worker === this.worker;
        const tabMatchesJob = tabId && String(tab?.id ?? tab?.tabId ?? '') === tabId;
        if (!taskOwned || !tabMatchesJob || !terminalStatuses.has(status)) return;

        const sharedWithActiveEngine = Object.entries(current.engines || {}).some(([other, state]) =>
          other !== engine && String(state.tab_id || '') === tabId && !terminalStatuses.has(state.status));
        let outcome = sharedWithActiveEngine ? 'preserved_shared_active_tab' : null;
        let attempts = 0, errorText = null;
        if (!outcome && typeof this.cua.listTabs === 'function') {
          try {
            const live = await this.cua.listTabs({ browser: this.browserId, emit: false });
            if (!live.some(item => String(item.id) === tabId)) outcome = 'already_absent';
          } catch (error) { errorText = `initial_inventory: ${String(error?.message ?? error).slice(0, 160)}`; }
        }
        if (!outcome) {
          for (let attempt = 1; attempt <= 2; attempt++) {
            attempts = attempt;
            try {
              const liveTab = typeof this.cua.getTab === 'function'
                ? await this.cua.getTab(tabId, { browser: this.browserId }) : tab;
              const liveId = String(liveTab?.id ?? liveTab?.tabId ?? '');
              if (liveId && liveId !== tabId) throw new Error('live_tab_id_mismatch');
              if (typeof liveTab?.close !== 'function') throw new Error('tab_close_unavailable');
              await this.browserShared(() => liveTab.close());
            } catch (error) {
              errorText = String(error?.message ?? error).slice(0, 200);
            }
            if (await waitUntilTabGone(tabId)) {
              outcome = attempt === 1 ? 'closed' : 'closed_after_retry';
              this.tabs.delete(tabId);
              break;
            }
            errorText ||= 'tab_still_open_after_close';
            if (attempt === 1) await delay(300);
          }
          if (!outcome) outcome = 'close_failed';
        } else if (outcome === 'already_absent') this.tabs.delete(tabId);

        const entry = { tab_id: tabId, engine, status, outcome, close_attempts: attempts };
        if (errorText) entry.error = errorText;
        if (outcome === 'closed' || outcome === 'closed_after_retry' || outcome === 'already_absent') {
          entry.verified_gone = true;
          entry.closed_at_utc = new Date().toISOString();
        }
        tabCleanup.push(entry);
        const after = context.current();
        await this.artifact(after, `tab-cleanup-r${after.revision}`, {
          schema_version: 1, job_id: id, run_id: this.run, worker_id: this.worker,
          observed_at_utc: new Date().toISOString(), tab_cleanup: [entry],
        });
      };
      for (const item of selected) {
        const saved = context.current().engines[item.engine];
        let tab;
        try { tab = await this.tab(saved.tab_id); }
        catch { await context.progress(item.engine, { status: 'tab_unavailable' }); continue; }
        // Unknown submission stays unknown until the page itself proves receipt.
        const prior = { ...saved.cursor, file_selected: saved.status !== 'submission_uncertain',
          tab_id: saved.tab_id, matches: saved.matches || [], result_url: saved.query_url,
          upload_verified: saved.query_ready === true };
        let record;
        try {
          ({ record } = await this.withScopeViewport(tab, item.engine,
            () => this.adapter.finishImage(tab, item.engine, { limit: resultLimit, timeoutMs, previous: prior })));
        } catch (error) {
          record = { engine: item.engine, status: 'awaiting_query', reason: 'engine_collection_error',
            error: String(error?.message ?? error).slice(0, 300), full_frame_verified: false,
            matches: saved.matches || [], result_url: saved.query_url, tab_id: saved.tab_id };
          records.push(record);
          await context.progress(item.engine, { status: 'awaiting_query' });
          await tab.markHandoff?.();
          continue;
        }
        const special = blocked(record.status);
        const assetStarted = Date.now();
        if (!special && record.status === 'query_ready' && record.matches?.length && typeof this.adapter.captureResultThumbnails === 'function') {
          record.matches = await this.adapter.captureResultThumbnails(tab, record.matches);
        }
        record.matches = await materializeResultThumbnails(this.jobs.store,
          path.join('runs', this.run, 'workers', this.worker), id, record.matches || []);
        record.thumbnail_capture_ms = Date.now() - assetStarted;
        record.result_capture = { scope: 'current rendered result page', limit: resultLimit,
          count: record.matches.length, limit_reached: record.matches.length >= resultLimit,
          thumbnails_saved: record.matches.filter(match => match.thumbnail?.capture_status === 'saved').length };
        records.push(record);
        const cursor = cursorOf(record);
        const cursorPatch = Object.keys(cursor).length ? { cursor } : {};
        if (special) {
          await context.progress(item.engine, { ...cursorPatch, status: special });
          await closeTerminalTab(item.engine, saved, tab);
          continue;
        }
        if (record.status === 'awaiting_query' && saved.status === 'submission_uncertain' && !record.upload_verified) {
          if (Object.keys(cursorPatch).length) await context.progress(item.engine, cursorPatch);
          await tab.markHandoff?.(); continue;
        }
        const queryReady = ['query_ready', 'needs_scope_verification'].includes(record.status) && record.upload_verified === true;
        await context.results([{ engine: item.engine, input_sha256: context.current().input.sha256,
          attempt_id: saved.attempt_id, tab_id: saved.tab_id, query_url: record.result_url ?? null,
          query_ready: queryReady, full_frame_verified: queryReady && record.full_frame_verified === true,
          matches: record.matches || [], ...cursorPatch }]);
        if (['awaiting_query','needs_scope_verification'].includes(record.status)) await tab.markHandoff?.();
        // Close each terminal result page as soon as its results and thumbnails
        // are committed, before moving on to another engine's page.
        await closeTerminalTab(item.engine, saved, tab);
      }
      const reportRef = await writeImageSearchResultReport(this.jobs.store, path.join('runs', this.run, 'workers', this.worker), context.current());
      // Keep each observation: a later stable result set may legitimately differ
      // from an earlier ROI/loading page, but earlier candidate evidence must survive.
      const observationStage = `collected-r${context.current().revision}`;
      const observationRef = path.join('runs', this.run, 'workers', this.worker, `${id}-${observationStage}.json`).replaceAll('\\', '/');
      const observed = { input: context.current().input, observed_at_utc: new Date().toISOString(), results: records,
        tab_cleanup: tabCleanup, report_ref: reportRef };
      await this.artifact(context.current(), observationStage, observed);
      await this.artifact(context.current(), 'collected', { ...observed, observation_ref: observationRef });
      await this.releaseSearchSlotIfSettled(id, tabCleanup);
      return { job_id: id, cached: this.jobs.cached(context.current()), plan: await this.jobs.plan(id),
        report_ref: reportRef, observation_ref: observationRef, record: { input: context.current().input,
          results: records, tab_cleanup: tabCleanup, report_ref: reportRef } };
    });
  }
  async recoverUnselectedUpload(id, engine) {
    this.requireBrowser();
    if (typeof this.adapter.inspectUnselectedUpload !== 'function') throw new Error('Upload entry inspection unavailable');
    return this.leased(id, async context => this.browserShared(async () => {
      const job = context.current(), saved = job.engines[engine], created = job.created_by;
      if (!saved || saved.status !== 'submission_uncertain' || !created?.run || !created?.worker) throw new Error('No uncertain upload with original submission record');
      const submittedPath = await this.jobs.store.safe(path.join('runs', created.run, 'workers', created.worker, `${id}-submitted.json`));
      const content = await this.jobs.store.bytes(submittedPath);
      if (!content) throw new Error('Original submission record missing');
      const original = JSON.parse(content), attempt = original.results?.find(record => record.engine === engine);
      if (!attempt || !['timeout', 'upload_failed'].includes(attempt.status)
        || attempt.file_selected !== false || attempt.selection_performed !== false
        || attempt.tab_id !== saved.tab_id || attempt.existing_query_detected === true) throw new Error('Original submission does not prove unselected input');
      const chooserNeverReceived = attempt.chooser_requested === true && attempt.chooser_received === false
        || attempt.chooser_received === undefined && /waiting for file chooser/i.test(attempt.error || '');
      const tab = await this.tab(saved.tab_id);
      let observed = await this.adapter.inspectUnselectedUpload(tab, engine);
      for (let retry = 0; retry < 3 && observed.entry_page && !observed.query_image_loaded
        && (!observed.file_input_present || observed.file_input_empty)
        && (!observed.popup_present || !observed.file_input_present)
        && !(observed.popup_present && chooserNeverReceived); retry++) {
        await new Promise(resolve => setTimeout(resolve, 500));
        observed = await this.adapter.inspectUnselectedUpload(tab, engine);
      }
      const evidence = { ...observed, tab_id: saved.tab_id, attempt_id: saved.attempt_id,
        prior_file_selected: attempt.file_selected, prior_selection_performed: attempt.selection_performed,
        chooser_never_received: chooserNeverReceived };
      await context.requeueUnselected(engine, evidence);
      await this.artifact(context.current(), 'submitted-before-unselected-retry', original);
      let entryReloaded = false;
      if (evidence.chooser_never_received && typeof tab.reload === 'function') {
        await tab.reload();
        entryReloaded = true;
      }
      return { job_id: id, requeued: true, entry_reloaded: entryReloaded, plan: await this.jobs.plan(id) };
    }));
  }
  /**
   * Re-arm an engine whose previous attempt failed before any tab or upload
   * existed. The original submission record must prove that no file was
   * selected and no query was performed; anything less stays blocked.
   */
  async retryUnsubmitted(id, { skipEngines = [] } = {}) {
    this.requireBrowser();
    const skipped = new Set(skipEngines);
    return this.leased(id, async context => {
      const job = context.current(), created = job.created_by;
      if (!created?.run || !created?.worker) return { job_id: id, requeued: [], plan: await this.jobs.plan(id) };
      const submittedPath = await this.jobs.store.safe(path.join('runs', created.run, 'workers', created.worker, `${id}-submitted.json`));
      const content = await this.jobs.store.bytes(submittedPath);
      if (!content) return { job_id: id, requeued: [], plan: await this.jobs.plan(id) };
      const original = JSON.parse(content);
      const eligible = [];
      for (const engine of ['google_lens', 'yandex']) {
        if (skipped.has(engine)) continue;
        const saved = job.engines[engine];
        const attempt = original.results?.find(record => record.engine === engine);
        if (saved.status !== 'blocked_upload' || saved.tab_id || saved.attempt_id || saved.query_url
          || saved.query_ready || saved.full_frame_verified || (saved.matches || []).length) continue;
        if (!attempt || !['upload_failed', 'timeout'].includes(attempt.status)
          || attempt.upload_attempted !== false || attempt.file_selected !== false
          || attempt.selection_performed !== false || attempt.chooser_requested !== false
          || attempt.chooser_received !== false || attempt.query_performed === true
          || attempt.tab_id) continue;
        eligible.push(engine);
      }
      if (!eligible.length) return { job_id: id, requeued: [], plan: await this.jobs.plan(id) };
      // The current bridge must answer before a stale browser state is re-armed.
      if (typeof this.cua?.listTabs === 'function') await this.cua.listTabs({ browser: this.browserId, emit: false });
      const evidence = { browser_state_fresh: true, browser_id: String(this.browserId),
        original_failure_before_tab: true };
      await context.requeueUnsubmitted(eligible, evidence);
      await this.artifact(context.current(), 'submitted-before-pretab-retry', { ...original, pretab_retry: evidence });
      return { job_id: id, requeued: eligible, plan: await this.jobs.plan(id) };
    });
  }
  /** One bounded session for a new or resumed image. Never resubmits an existing engine. */
  async runImage(metadata, { maxCollects = 8, retryDelayMs = 750, skipEngines = [] } = {}) {
    if (!Number.isSafeInteger(maxCollects) || maxCollects < 1 || maxCollects > 8
      || !Number.isSafeInteger(retryDelayMs) || retryDelayMs < 0 || retryDelayMs > 10000) throw new Error('Invalid run options');
    if (!Array.isArray(skipEngines) || skipEngines.some(engine => !['google_lens','yandex'].includes(engine))) throw new Error('Invalid skipped engines');
    const skippedEngines = [...new Set(skipEngines)];
    const startedAt = Date.now();
    let submitted = await this.submit(metadata, { skipEngines: skippedEngines });
    const pretabRetries = [], pretabRetryErrors = [];
    let pretabRetryMs = 0, pretabResubmitMs = 0;
    const mayRetryUnsubmitted = (submitted.plan?.engines || []).some(item =>
      item.status === 'blocked_upload' && !item.tab_id && !item.attempt_id && !skippedEngines.includes(item.engine));
    if (!submitted.cached && mayRetryUnsubmitted) {
      const retryStarted = Date.now();
      try {
        const retry = await this.retryUnsubmitted(submitted.job_id, { skipEngines: skippedEngines });
        pretabRetryMs = Date.now() - retryStarted;
        if (retry.requeued.length) {
          pretabRetries.push(...retry.requeued);
          const resubmitStarted = Date.now();
          submitted = await this.submit(metadata, { skipEngines: skippedEngines });
          pretabResubmitMs = Date.now() - resubmitStarted;
        }
      } catch (error) {
        pretabRetryMs = Date.now() - retryStarted;
        pretabRetryErrors.push({ error: String(error?.message ?? error).slice(0, 200) });
      }
    }
    const submittedMs = Date.now() - startedAt;
    let current = submitted, collectedRounds = 0;
    const unselectedRetries = [], recoveryErrors = [];
    const stalledEngines = new Set();
    let recoveryMs = 0, retrySubmitMs = 0, collectionMs = 0;
    const recoverable = new Set([
      ...(submitted.record?.results ?? []).filter(record => ['timeout', 'upload_failed'].includes(record.status)
        && record.file_selected === false && record.selection_performed === false).map(record => record.engine),
      ...(submitted.plan?.engines ?? []).filter(item => item.status === 'submission_uncertain').map(item => item.engine),
    ]);
    for (const engine of recoverable) {
      const recoveryStarted = Date.now();
      try { await this.recoverUnselectedUpload(submitted.job_id, engine); unselectedRetries.push(engine); }
      catch (error) { recoveryErrors.push({ engine, error: String(error?.message ?? error).slice(0, 200) }); }
      recoveryMs += Date.now() - recoveryStarted;
    }
    if (unselectedRetries.length) {
      const retryStarted = Date.now();
      current = await this.submit(metadata, { skipEngines: skippedEngines });
      retrySubmitMs = Date.now() - retryStarted;
    }
    while (collectedRounds < maxCollects) {
      const plan = current.plan ?? await this.jobs.plan(submitted.job_id);
      if (!plan.engines.some(item => !stalledEngines.has(item.engine) && ['collect_existing_query', 'recover_existing_query'].includes(item.action))) break;
      if (collectedRounds && retryDelayMs) await new Promise(resolve => setTimeout(resolve, retryDelayMs));
      const collectionStarted = Date.now();
      current = await this.collect(submitted.job_id, { skipEngines: [...new Set([...stalledEngines, ...skippedEngines])] });
      collectionMs += Date.now() - collectionStarted;
      collectedRounds++;
      for (const item of current.record?.results ?? [])
        if (['safe_search_hidden', 'sites_selection_uncertain', 'exact_selection_uncertain'].includes(item.reason)) stalledEngines.add(item.engine);
      if (current.cached) break;
    }
    return { ...current, collected_rounds: collectedRounds, submitted_cached: submitted.cached === true,
      pretab_retries: pretabRetries, pretab_retry_errors: pretabRetryErrors,
      unselected_retries: unselectedRetries, recovery_errors: recoveryErrors,
      timings_ms: { submit: submittedMs, pretab_retry: pretabRetryMs, pretab_resubmit: pretabResubmitMs,
        recovery: recoveryMs, retry_submit: retrySubmitMs, collect: collectionMs, total: Date.now() - startedAt } };
  }
}

export function summarizeImageSearch(result) {
  return { job_id: result.job_id, cached: result.cached === true,
    engines: (result.plan?.engines || []).map(({ engine, status, action }) => ({ engine, status, next_action: action })) };
}
