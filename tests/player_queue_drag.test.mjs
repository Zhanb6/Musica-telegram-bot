import test from 'node:test';
import assert from 'node:assert/strict';
import { bindQueueDrag } from '../player/static/queue_drag.mjs';

class Surface {
  constructor() { this.listeners = new Map(); this.isConnected = true; this.classes = new Set(); this.classList = { add: name => this.classes.add(name), remove: (...names) => names.forEach(name => this.classes.delete(name)) }; this.style = { setProperty: (name, value) => { this.style[name] = value; }, removeProperty: name => { delete this.style[name]; } }; }
  addEventListener(name, fn) { if (!this.listeners.has(name)) this.listeners.set(name, new Set()); this.listeners.get(name).add(fn); }
  removeEventListener(name, fn) { this.listeners.get(name)?.delete(fn); }
  emit(name, values = {}) { const event = { button: 0, isPrimary: true, pointerId: 7, clientX: 30, clientY: 30, cancelable: true, preventDefault() { this.prevented = true; }, stopPropagation() {}, ...values }; for (const fn of this.listeners.get(name) || []) fn(event); return event; }
  count() { return [...this.listeners.values()].reduce((sum, set) => sum + set.size, 0); }
}
function fixture() {
  let sequence = 0;
  const timers = new Map(), frames = new Map(), calls = [];
  const window = new Surface();
  Object.assign(window, { setTimeout: fn => { const id = ++sequence; timers.set(id, fn); return id; }, clearTimeout: id => timers.delete(id), requestAnimationFrame: fn => { const id = ++sequence; frames.set(id, fn); return id; }, cancelAnimationFrame: id => frames.delete(id), getComputedStyle: () => ({ overflowY: 'auto' }) });
  const document = new Surface(); document.defaultView = window; document.body = new Surface();
  const scroller = new Surface(); Object.assign(scroller, { parentElement: document.body, scrollHeight: 600, clientHeight: 200, scrollTop: 0, getBoundingClientRect: () => ({ top: 0, bottom: 200 }) });
  const rows = [0, 1, 2].map(index => { const row = new Surface(); row.getBoundingClientRect = () => ({ top: index * 60 - scroller.scrollTop, bottom: (index + 1) * 60 - scroller.scrollTop }); return { index, element: row }; });
  const handle = new Surface(); Object.assign(handle, { ownerDocument: document, parentElement: scroller, captured: false, setPointerCapture() { this.captured = true; }, hasPointerCapture() { return this.captured; }, releasePointerCapture() { this.captured = false; this.emit('lostpointercapture'); } });
  let valid = true;
  const cleanup = bindQueueDrag(handle, { index: 0, isCurrent: () => valid, getTargets: () => rows, onMove: index => calls.push(index) });
  const frame = () => { for (const [id, fn] of [...frames]) { frames.delete(id); fn(); } };
  return { handle, document, window, rows, scroller, timers, frames, calls, cleanup, frame, stale: () => { valid = false; } };
}

test('movement without a hold reorders by instance index, including duplicate track IDs', () => {
  const f = fixture();
  f.handle.emit('pointerdown', { pointerType: 'touch' });
  f.handle.emit('pointermove', { clientY: 145 });
  assert.equal(f.handle.classes.has('queue-drag-active'), true);
  assert.equal(f.rows[2].element.classes.has('queue-drag-target') && f.rows[2].element.classes.has('queue-drag-after'), true);
  assert.equal(f.rows[0].element.style.transform, 'translateY(115px)');
  f.handle.emit('pointerup', { clientY: 145 });
  assert.deepEqual(f.calls, [2]); assert.equal(f.rows[0].element.style.transform, undefined); assert.equal(f.frames.size, 0); assert.equal(f.handle.captured, false);
  f.cleanup();
});

test('tap, short movement and unrelated pointer never reorder', () => {
  for (const scenario of ['tap', 'short', 'other']) {
    const f = fixture(); f.handle.emit('pointerdown');
    if (scenario === 'short') { f.handle.emit('pointermove', { clientY: 33 }); }
    else if (scenario === 'other') { f.handle.emit('pointermove', { pointerId: 8, clientY: 150 }); }
    f.handle.emit('pointerup', { clientY: 150 });
    assert.deepEqual(f.calls, [], scenario); assert.equal(f.timers.size, 0); f.cleanup();
  }
});

test('all interruption routes cancel without committing or retaining scheduled work', () => {
  for (const reason of ['pointercancel', 'lostpointercapture', 'Escape', 'visibility', 'blur', 'cleanup', 'stale', 'detach']) {
    const f = fixture(); f.handle.emit('pointerdown'); f.handle.emit('pointermove', { clientY: 150 });
    if (reason === 'Escape') f.document.emit('keydown', { key: 'Escape' });
    else if (reason === 'visibility') { f.document.hidden = true; f.document.emit('visibilitychange'); }
    else if (reason === 'blur') f.window.emit('blur');
    else if (reason === 'cleanup') f.cleanup();
    else if (reason === 'stale') { f.stale(); f.frame(); }
    else if (reason === 'detach') { f.handle.isConnected = false; f.frame(); }
    else f.handle.emit(reason);
    f.handle.emit('pointerup', { clientY: 150 });
    assert.deepEqual(f.calls, [], reason); assert.equal(f.frames.size, 0, reason); assert.equal(f.timers.size, 0, reason);
    assert.equal(f.rows.some(row => row.element.classes.has('queue-drag-target')), false, reason); f.cleanup();
  }
});

test('autoscroll uses only nearest queue scroll area and stops after drop', () => {
  const f = fixture(); f.handle.emit('pointerdown');
  assert.equal(f.frames.size, 0);
  f.handle.emit('pointermove', { clientY: 195 }); f.frame();
  assert.ok(f.scroller.scrollTop > 0 && f.scroller.scrollTop <= 10);
  assert.equal(f.frames.size, 1);
  f.handle.emit('pointercancel'); const previous = f.scroller.scrollTop; f.frame();
  assert.equal(f.scroller.scrollTop, previous); assert.equal(f.frames.size, 0); f.cleanup();
});

test('cleanup before movement removes listeners, capture and timer, and can run twice', () => {
  const f = fixture(); f.handle.emit('pointerdown'); f.cleanup(); f.cleanup();
  assert.equal(f.handle.count() + f.document.count() + f.window.count(), 0);
  assert.equal(f.handle.captured, false); assert.equal(f.timers.size + f.frames.size, 0); assert.deepEqual(f.calls, []);
});

test('stale state on drop never commits even before next animation frame', () => {
  const f = fixture(); f.handle.emit('pointerdown'); f.handle.emit('pointermove', { clientY: 150 }); f.stale();
  f.handle.emit('pointerup', { clientY: 150 }); assert.deepEqual(f.calls, []); f.cleanup();
});
