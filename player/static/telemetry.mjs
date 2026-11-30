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
    this.segmentSampleAt = this.lastSampleAt;
    this.lastSafeAt = this.lastSampleAt;
    this.lastFlushAt = this.lastSampleAt;
    this.pendingSeconds = this.pendingWallSeconds = this.pendingMediaSeconds = 0;
    this.lastRate = 1;
    // Old servers retain their short heartbeat contract during a rolling update.
    this.progressInterval = 5000;
    this.sampledProgress = false;
  }

  ensureStarted() {
    if (!this.ready) {
      this.ready = this.transport.enqueue(async () => {
        if (this.disabled) return null;
        const session = await this.transport.post('/api/playback/start', { track_id: this.trackId });
        if (session.sampled_progress === true && session.progress_interval_seconds === 30) {
          this.sampledProgress = true;
          this.progressInterval = 30000;
        }
        return session;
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

  post(event, position, samples = {}) {
    if (!this.ready || this.disabled) return;
    const seq = ++this.sequence;
    const capturedPosition = Math.max(0, Number(position) || 0);
    this.transport.enqueue(async () => {
      if (this.disabled) return;
      const session = await this.ready;
      if (!session || this.disabled) return;
      const result = await this.transport.post('/api/playback/event', {
        playback_id: session.playback_id, seq, event, position: capturedPosition, ...samples,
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
    this.segmentSampleAt = this.lastSafeAt = this.lastFlushAt = this.lastSampleAt;
    this.pendingSeconds = this.pendingWallSeconds = this.pendingMediaSeconds = 0;
  }

  playing(position, rate = 1) {
    if (this.closed || this.disabled || this.running) return;
    this.ensureStarted();
    this.baseline(position);
    this.lastRate = Math.min(4, Math.max(0.25, Number(rate) || 1));
    this.running = true;
    this.post('playing', position);
  }

  sample(position, rate = 1) {
    if (!this.running || this.closed || this.disabled) return;
    const current = Math.max(0, Number(position) || 0);
    const now = this.now();
    const elapsed = Math.max(0, (now - this.lastSampleAt) / 1000);
    const advance = current - this.lastPosition;
    const unobserved = elapsed > 10 || (advance > 0 && now - this.lastSafeAt > 10000);
    if (unobserved || advance < -0.15 || advance > Math.max(1, elapsed * this.lastRate + 0.75)) {
      this.transition(unobserved ? 'buffering' : 'seek', current);
      this.playing(current, rate);
      return;
    }
    if (advance >= 0) {
      const observedAdvance = Math.max(0, current - this.lastSafePosition);
      this.lastSafePosition = Math.max(this.lastSafePosition, current);
      // Equal positions can be rounded observations of advancing audio. Retain
      // their wall time, but credit only the aggregate media advancement below.
      this.pendingWallSeconds += elapsed;
      if (observedAdvance > 0) {
        this.lastSafeAt = now;
        this.pendingMediaSeconds += observedAdvance / this.lastRate;
      }
      this.pendingSeconds = Math.min(this.pendingWallSeconds, this.pendingMediaSeconds);
    }
    this.lastPosition = current;
    this.lastSampleAt = now;
    this.lastRate = Math.min(4, Math.max(0.25, Number(rate) || 1));
    // timeupdate already wakes the player; no independent periodic timer is needed.
    if (now - this.lastFlushAt >= this.progressInterval) this.progress();
  }

  progress() {
    if (!this.running || this.closed || this.disabled) return;
    if (this.lastSafePosition > this.lastProgressPosition + 0.001) {
      const samples = this.sampledProgress ? {
        listened_seconds: this.pendingSeconds,
        sampled_seconds: Math.max(0, (this.lastSafeAt - this.segmentSampleAt) / 1000),
      } : {};
      this.post('progress', this.lastSafePosition, samples);
      this.lastProgressPosition = this.lastSafePosition;
      this.pendingSeconds = this.pendingWallSeconds = this.pendingMediaSeconds = 0;
      this.lastFlushAt = this.now();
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
