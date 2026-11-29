export class SerialTransport {
  constructor(request, { sleep = ms => new Promise(resolve => setTimeout(resolve, ms)) } = {}) {
    this.request = request;
    this.sleep = sleep;
    this.tail = Promise.resolve();
    this.keepalive = false;
  }

  enqueue(operation) {
    const result = this.tail.then(operation);
    this.tail = result.catch(() => undefined);
    return result;
  }

  async post(path, payload, { isCurrent = () => true } = {}) {
    for (let attempt = 0; ; attempt += 1) {
      if (!isCurrent()) throw Object.assign(new Error('Playback session changed'), { status: 401, code: 'stale_session' });
      try {
        return await this.request(path, payload, { keepalive: this.keepalive });
      } catch (error) {
        const retryable = !error.status || error.status === 429 || error.status >= 500;
        if (!retryable || attempt >= 2) throw error;
        await this.sleep(Math.min(15000, Math.max(250, (error.retryAfter || 0.5 * 2 ** attempt) * 1000)));
      }
    }
  }

  idle() { return this.tail; }
}

export function scopedTransport(transport, isCurrent) {
  return {
    enqueue: operation => transport.enqueue(() => isCurrent() ? operation() : null),
    post: (path, payload) => transport.post(path, payload, { isCurrent }),
  };
}

// Positions are sampled while audio genuinely advances. A seek or a suspended
// webview starts a new baseline instead of turning skipped time into listening.
export class PlaybackReporter {
  constructor(trackId, transport, {
    now = () => performance.now(), onInactive = () => {}, onError = () => {}, onCredit = () => {},
  } = {}) {
    this.trackId = trackId;
    this.transport = transport;
    this.now = now;
    this.onInactive = onInactive;
    this.onError = onError;
    this.onCredit = onCredit;
    this.ready = null;
    this.sequence = 0;
    this.running = false;
    this.closed = false;
    this.disabled = false;
    this.lastPosition = 0;
    this.lastSafePosition = 0;
    this.lastProgressPosition = 0;
    this.lastSampleAt = this.now();
  }

  ensureStarted() {
    if (!this.ready) {
      this.ready = this.transport.enqueue(async () => {
        if (this.disabled) return null;
        return this.transport.post('/api/playback/start', { track_id: this.trackId });
      });
      this.ready.catch(error => this.fail(error));
    }
  }

  fail(error) {
    if (this.disabled) return;
    this.disabled = true;
    this.running = false;
    if (error.code === 'inactive_playback' || error.status === 409) this.onInactive();
    else this.onError(error);
  }

  post(event, position) {
    if (!this.ready || this.disabled) return;
    const seq = ++this.sequence;
    const capturedPosition = Math.max(0, Number(position) || 0);
    this.transport.enqueue(async () => {
      if (this.disabled) return;
      const session = await this.ready;
      if (!session || this.disabled) return;
      const result = await this.transport.post('/api/playback/event', {
        playback_id: session.playback_id, seq, event, position: capturedPosition,
      });
      if (result.active === false) {
        const error = new Error('Playback was opened elsewhere');
        error.code = 'inactive_playback';
        error.status = 409;
        throw error;
      }
      this.onCredit(result);
    }).catch(error => this.fail(error));
  }

  baseline(position) {
    this.lastPosition = this.lastSafePosition = this.lastProgressPosition = Math.max(0, Number(position) || 0);
    this.lastSampleAt = this.now();
  }

  playing(position) {
    if (this.closed || this.disabled || this.running) return;
    this.ensureStarted();
    this.baseline(position);
    this.running = true;
    this.post('playing', position);
  }

  sample(position, rate = 1) {
    if (!this.running || this.closed || this.disabled) return;
    const current = Math.max(0, Number(position) || 0);
    const now = this.now();
    const elapsed = Math.max(0, (now - this.lastSampleAt) / 1000);
    const advance = current - this.lastPosition;
    if (elapsed > 10 || advance < -0.15 || advance > Math.max(1, elapsed * Math.max(0.1, rate) + 0.75)) {
      this.transition(elapsed > 10 ? 'buffering' : 'seek', current);
      this.playing(current);
      return;
    }
    if (advance >= 0) this.lastSafePosition = current;
    this.lastPosition = current;
    this.lastSampleAt = now;
  }

  progress() {
    if (!this.running || this.closed || this.disabled) return;
    if (this.lastSafePosition > this.lastProgressPosition + 0.001) {
      this.post('progress', this.lastSafePosition);
      this.lastProgressPosition = this.lastSafePosition;
    }
  }

  transition(event, position) {
    if (this.closed || this.disabled) return;
    this.progress();
    if (this.ready) this.post(event, position);
    this.running = false;
    this.baseline(position);
  }

  abandon() { this.disabled = true; this.closed = true; this.running = false; }

  close(position) {
    if (this.closed) return;
    this.transition('pause', position);
    this.closed = true;
  }
}
