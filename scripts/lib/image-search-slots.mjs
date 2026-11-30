export const MAX_ACTIVE_IMAGE_SEARCH_JOBS = 20;
export const MAX_ACTIVE_ENGINE_JOBS = 12;

/** Cross-process project-wide cap for query jobs that still own browser tabs. */
export class ImageSearchSlots {
  constructor(store, filename = 'runs/image-search-browser-coordination/browser-slots.json',
    { maxEngineJobs = MAX_ACTIVE_IMAGE_SEARCH_JOBS } = {}) {
    this.store = store;
    this.filename = filename;
    this.maxEngineJobs = maxEngineJobs;
  }
  async init() { this.path = await this.store.safe(this.filename); return this; }
  async read() {
    const bytes = await this.store.bytes(this.path);
    const value = bytes ? JSON.parse(bytes) : { schema_version: 1, max_active_jobs: MAX_ACTIVE_IMAGE_SEARCH_JOBS, jobs: {} };
    if (value.schema_version !== 1 || value.max_active_jobs !== MAX_ACTIVE_IMAGE_SEARCH_JOBS
      || !value.jobs || typeof value.jobs !== 'object' || Array.isArray(value.jobs)) throw new Error('Invalid image-search slot registry');
    return value;
  }
  async tryAcquire(jobId, owner, { engines = [] } = {}) {
    return this.store.locked(async () => {
      const registry = await this.read();
      if (registry.jobs[jobId]) return { acquired: true, existing: true, active: Object.keys(registry.jobs).length };
      const active = Object.keys(registry.jobs).length;
      if (active >= MAX_ACTIVE_IMAGE_SEARCH_JOBS) return { acquired: false, existing: false, active, limit: MAX_ACTIVE_IMAGE_SEARCH_JOBS };
      const requested = [...new Set((engines || []).filter(Boolean).map(String))];
      const counts = {};
      for (const job of Object.values(registry.jobs)) {
        for (const engine of job.engines || []) counts[engine] = (counts[engine] || 0) + 1;
      }
      for (const engine of requested) {
        if ((counts[engine] || 0) >= this.maxEngineJobs) {
          return { acquired: false, existing: false, active, limit: MAX_ACTIVE_IMAGE_SEARCH_JOBS,
            engine, engine_limit: this.maxEngineJobs };
        }
      }
      registry.jobs[jobId] = { job_id: jobId, ...owner, engines: requested, acquired_at: new Date().toISOString() };
      await this.store.atomic(this.path, `${JSON.stringify(registry, null, 2)}\n`);
      return { acquired: true, existing: false, active: active + 1 };
    });
  }
  async release(jobId) {
    return this.store.locked(async () => {
      const registry = await this.read();
      if (!registry.jobs[jobId]) return { released: false, active: Object.keys(registry.jobs).length };
      delete registry.jobs[jobId];
      await this.store.atomic(this.path, `${JSON.stringify(registry, null, 2)}\n`);
      return { released: true, active: Object.keys(registry.jobs).length };
    });
  }
  async active() { return Object.keys((await this.read()).jobs); }
}
