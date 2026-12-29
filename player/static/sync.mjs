import { PREFERENCE_LIMIT } from './preferences.mjs';

const copy = value => JSON.parse(JSON.stringify(value));
const canonical = value => Array.isArray(value) ? value.map(canonical) : value && typeof value === 'object' ? Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])])) : value;
const fingerprint = value => JSON.stringify(canonical(value));
const validState = value => value && Number.isInteger(value.revision) && value.revision >= 0 && value.preferences && typeof value.preferences === 'object';

export class PreferenceSync {
  constructor({ read, write, onState = () => {}, onStatus = () => {}, onConflict = () => {}, onChange = () => {}, now = Date.now, schedule = (callback, delay) => setTimeout(callback, delay), cancel = timer => clearTimeout(timer) }) {
    Object.assign(this, { read, write, onState, onStatus, onConflict, onChange, now, schedule, cancel });
    this.revision = null; this.pending = null; this.remote = null; this.dirty = false; this.version = 0; this.lastRead = -Infinity; this.disposed = false; this.timer = null; this.conflict = null; this.sending = null; this.loading = null;
  }
  async connect(local, migrate = false, metadata = null) {
    this.pending = copy(local); this.migrate = migrate;
    if (metadata?.dirty === true) { this.dirty = true; this.version++; this.revision = Number.isInteger(metadata.revision) && metadata.revision >= 0 ? metadata.revision : null; }
    return this.refresh({ force: true });
  }
  edit(preferences) {
    if (this.disposed || fingerprint(preferences) === fingerprint(this.pending)) return;
    this.pending = copy(preferences); this.version++; this.dirty = !this.remote || fingerprint(this.pending) !== fingerprint(this.remote.preferences);
    this.onChange({ dirty: this.dirty, revision: this.revision });
    if (this.dirty && !this.conflict) this.defer();
  }
  defer() {
    this.cancel(this.timer);
    this.timer = this.schedule(() => { this.timer = null; this.flush(); }, 800);
  }
  offline(error) {
    this.onStatus('offline', error);
    if (error?.status === 401) return;
    this.cancel(this.timer);
    this.timer = this.schedule(() => { this.timer = null; this.refresh({ force: true }); }, 30000);
  }
  latestRevision() { return Math.max(this.revision ?? -1, this.remote?.revision ?? -1, this.conflict?.revision ?? -1); }
  adopt(remote) {
    if (remote.revision < this.latestRevision()) return false;
    this.revision = remote.revision; this.remote = copy(remote); this.pending = copy(remote.preferences); this.dirty = false; this.conflict = null;
    this.onChange({ dirty: false, revision: this.revision }); this.onConflict(null); this.onState(remote, { preferences: true }); this.onStatus('saved');
  }
  setConflict(remote) {
    if (remote.revision < this.latestRevision()) return false;
    this.conflict = copy(remote); this.onChange({ dirty: true, revision: this.revision }); this.onState(remote, { preferences: false }); this.onConflict(this.conflict); this.onStatus('conflict');
  }
  async refresh({ force = false } = {}) {
    if (this.disposed || this.sending) return false;
    if (this.loading) return this.loading;
    if (!force && this.now() - this.lastRead < 15000) return false;
    this.lastRead = this.now();
    const operation = (async () => {
      try {
        const remote = await this.read();
        if (this.disposed) return false;
        if (!validState(remote)) throw new Error('Invalid player settings');
        // A read started before a successful write must not roll its acknowledgement back.
        if (remote.revision < this.latestRevision()) return false;
        if (this.revision === null) {
          if ((this.migrate || this.dirty) && remote.revision === 0) {
            this.revision = 0; this.remote = copy(remote); this.dirty = fingerprint(this.pending) !== fingerprint(remote.preferences); this.migrate = false;
            this.onChange({ dirty: this.dirty, revision: this.revision }); this.onState(remote, { preferences: false }); if (this.dirty) this.defer(); else this.adopt(remote);
          } else if (this.dirty && fingerprint(this.pending) !== fingerprint(remote.preferences)) this.setConflict(remote);
          else this.adopt(remote);
        } else if (remote.revision === this.revision) {
          this.remote = copy(remote); this.onState(remote, { preferences: false });
          if (this.dirty && fingerprint(this.pending) === fingerprint(remote.preferences)) this.adopt(remote);
          else if (this.dirty && !this.conflict) this.defer(); else if (!this.conflict) this.onStatus('saved');
        } else if (this.dirty && fingerprint(this.pending) !== fingerprint(remote.preferences)) this.setConflict(remote);
        else this.adopt(remote);
        return true;
      } catch (error) { if (!this.disposed) this.offline(error); return false; }
    })();
    this.loading = operation;
    try { return await operation; } finally { if (this.loading === operation) this.loading = null; }
  }
  async flush({ keepalive = false } = {}) {
    this.cancel(this.timer); this.timer = null;
    if (this.disposed || this.conflict || !this.dirty) return false;
    if (this.sending) return this.sending;
    if (this.revision === null) { await this.refresh({ force: true }); if (this.revision === null || this.conflict || !this.dirty || this.disposed) return false; }
    if (this.pending.queue?.length > PREFERENCE_LIMIT || this.pending.context?.length > PREFERENCE_LIMIT) {
      this.onStatus('invalid', new Error(`В очереди больше ${PREFERENCE_LIMIT} песен. Убери лишние записи, чтобы синхронизировать её.`)); return false;
    }
    const version = this.version, preferences = copy(this.pending), revision = this.revision;
    this.onStatus('saving');
    const operation = (async () => {
      try {
        const remote = await this.write({ revision, preferences }, { keepalive });
        if (this.disposed) return false;
        if (!validState(remote) || remote.revision <= revision) throw new Error('Invalid settings revision');
        if (remote.revision < this.latestRevision()) return false;
        if (version === this.version) this.adopt(remote);
        else {
          this.revision = remote.revision; this.remote = copy(remote); this.dirty = fingerprint(this.pending) !== fingerprint(remote.preferences);
          this.onChange({ dirty: this.dirty, revision: this.revision }); this.onState(remote, { preferences: false }); if (this.dirty) this.defer(); else this.onStatus('saved');
        }
        return true;
      } catch (error) {
        if (this.disposed) return false;
        if (error.code === 'state_conflict' && validState(error.state)) {
          if (error.state.revision < this.latestRevision()) return false;
          if (fingerprint(this.pending) === fingerprint(error.state.preferences)) this.adopt(error.state);
          else this.setConflict(error.state);
        } else if (error.status === 400) this.onStatus('invalid', error); else this.offline(error);
        return false;
      }
    })();
    this.sending = operation;
    try { return await operation; } finally { if (this.sending === operation) this.sending = null; }
  }
  useRemote() { if (!this.disposed && this.conflict) { this.version++; this.adopt(this.conflict); } }
  async keepLocal() {
    if (this.disposed || !this.conflict) return Promise.resolve(false);
    this.version++; this.revision = this.conflict.revision; this.remote = this.conflict; this.conflict = null; this.onConflict(null);
    this.dirty = fingerprint(this.pending) !== fingerprint(this.remote.preferences); this.onChange({ dirty: this.dirty, revision: this.revision });
    if (!this.dirty) { this.adopt(this.remote); return true; }
    // Complete the earlier CAS before sending this explicit decision at its chosen base.
    if (this.sending) await this.sending;
    if (this.disposed || this.conflict || !this.dirty) return false;
    return this.flush();
  }
  dispose() { this.disposed = true; this.cancel(this.timer); this.timer = null; }
}
