/**
 * Small adaptive permit gate for browser work.
 *
 * It never exceeds the configured maximum. Successful jobs raise the limit in
 * fixed steps; repeated failures or a provider block lower it back to the
 * minimum. Waiting workers are released in FIFO order as capacity opens.
 */
export class AdaptiveConcurrency {
  constructor({ min = 5, max = 20, step = 5, successesToRaise = 5, failuresToLower = 2 } = {}) {
    for (const [name, value, low, high] of [
      ['min', min, 1, 20], ['max', max, 1, 20], ['step', step, 1, 20],
      ['successesToRaise', successesToRaise, 1, 100], ['failuresToLower', failuresToLower, 1, 100],
    ]) {
      if (!Number.isSafeInteger(value) || value < low || value > high) throw new Error(`${name} must be ${low}–${high}`);
    }
    if (min > max) throw new Error('min cannot exceed max');
    this.min = min;
    this.max = max;
    this.step = step;
    this.successesToRaise = successesToRaise;
    this.failuresToLower = failuresToLower;
    this.limit = min;
    this.active = 0;
    this.successStreak = 0;
    this.failureStreak = 0;
    this.waiters = [];
    this.events = [];
    this.closed = false;
  }

  snapshot() {
    return { active: this.active, limit: this.limit, min: this.min, max: this.max,
      success_streak: this.successStreak, failure_streak: this.failureStreak,
      waiting: this.waiters.length, events: this.events.slice(-20) };
  }

  _event(reason, previous) {
    if (previous === this.limit && reason !== 'provider_block') return;
    this.events.push({ at: new Date().toISOString(), reason, previous, limit: this.limit, active: this.active });
    if (this.events.length > 50) this.events.shift();
  }

  _setLimit(value, reason) {
    const previous = this.limit;
    this.limit = Math.max(this.min, Math.min(this.max, value));
    this._event(reason, previous);
  }

  _drain() {
    while (!this.closed && this.waiters.length && this.active < this.limit) {
      const waiter = this.waiters.shift();
      this.active += 1;
      waiter.resolve(this.active);
    }
  }

  async acquire() {
    if (this.closed) throw new Error('Adaptive gate is closed');
    if (this.active < this.limit) {
      this.active += 1;
      return this.active;
    }
    return new Promise((resolve, reject) => { this.waiters.push({ resolve, reject }); });
  }

  release({ success = false, failure = false, blocked = false } = {}) {
    this.active = Math.max(0, this.active - 1);
    if (blocked) {
      this.successStreak = 0;
      this.failureStreak = 0;
      this._setLimit(this.min, 'provider_block');
    } else if (failure) {
      this.successStreak = 0;
      this.failureStreak += 1;
      if (this.failureStreak >= this.failuresToLower && this.limit > this.min) {
        this._setLimit(Math.max(this.min, this.limit - this.step), 'failure_backoff');
        this.failureStreak = 0;
      }
    } else if (success) {
      this.failureStreak = 0;
      this.successStreak += 1;
      if (this.successStreak >= this.successesToRaise && this.limit < this.max) {
        this._setLimit(Math.min(this.max, this.limit + this.step), 'success_ramp');
        this.successStreak = 0;
      }
    }
    this._drain();
  }

  close() {
    this.closed = true;
    for (const waiter of this.waiters.splice(0)) waiter.reject(new Error('Adaptive gate is closed'));
  }
}
