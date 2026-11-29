import test from 'node:test';
import assert from 'node:assert/strict';
import { openSheet, closeSheet } from '../player/static/sheet_gestures.mjs';
import { pageScrollPosition, scrollPageTo } from '../player/static/modal_scroll.mjs';

class Style {
  constructor() { this.values = new Map(); }
  setProperty(key, value, priority = '') { this.values.set(key, [value, priority]); }
  getPropertyValue(key) { return this.values.get(key)?.[0] || ''; }
  getPropertyPriority(key) { return this.values.get(key)?.[1] || ''; }
  removeProperty(key) { this.values.delete(key); }
}
function environment() {
  const handlers = {};
  const window = { scrollX: 17, scrollY: 400, restores: [], scrollTo(position) { this.scrollX = position.left; this.scrollY = position.top; this.restores.push(position); }, getComputedStyle: node => ({ overflowY: node.overflow || 'visible' }) };
  const document = { defaultView: window, body: { style: new Style(), getBoundingClientRect: () => ({ width: 356 }) }, documentElement: { style: new Style() }, addEventListener(type, handler) { (handlers[type] ||= []).push(handler); } };
  document.body.style.setProperty('position', 'relative', 'important'); document.body.style.setProperty('top', '3px'); document.documentElement.style.setProperty('overflow', 'auto', 'important');
  const makeDialog = () => ({ ownerDocument: document, open: false, listeners: {}, parentElement: null, style: new Style(), classList: { add() {}, remove() {} },
    addEventListener(type, handler) { (this.listeners[type] ||= []).push(handler); },
    showModal() { this.open = true; }, close() { this.open = false; this.listeners.close?.forEach(handler => handler()); },
    contains(target) { for (let node = target; node; node = node.parentElement) if (node === this) return true; return false; },
  });
  const touch = (type, target, y) => { const event = { touches: [{ clientX: 100, clientY: y }], target, cancelable: true, preventDefault() { this.prevented = true; } }; handlers[type]?.forEach(handler => handler(event)); return event; };
  return { window, document, makeDialog, touch };
}

test('first modal fixes the background and last native close restores exact scroll and style priorities', () => {
  const { window, document, makeDialog } = environment(); const full = makeDialog(), action = makeDialog();
  const originalBody = [...document.body.style.values], originalHtml = [...document.documentElement.style.values];
  openSheet(full); assert.equal(document.body.style.getPropertyValue('position'), 'fixed'); assert.equal(document.body.style.getPropertyValue('top'), '-400px');
  window.scrollY = 0; window.scrollX = 0;
  assert.deepEqual(pageScrollPosition(), { x: 17, y: 400 });
  openSheet(action); closeSheet(action); assert.equal(document.body.style.getPropertyValue('position'), 'fixed'); assert.equal(window.restores.length, 0);
  document.documentElement.style.setProperty('--keyboard-editor-height', '86px');
  closeSheet(full);
  assert.deepEqual([...document.body.style.values], originalBody);
  assert.deepEqual([...document.documentElement.style.values].filter(([key]) => !key.startsWith('--')), originalHtml);
  assert.equal(document.documentElement.style.getPropertyValue('--keyboard-editor-height'), '86px');
  assert.deepEqual([window.scrollX, window.scrollY], [17, 400]); assert.equal(window.restores.length, 1);
});

test('app navigation while locked updates logical destination without reading fixed-body window zero', () => {
  const { window, document, makeDialog } = environment(); const dialog = makeDialog(); openSheet(dialog); window.scrollX = 0; window.scrollY = 0;
  scrollPageTo({ top: 75, left: 3, behavior: 'instant' });
  assert.deepEqual(pageScrollPosition(), { x: 3, y: 75 }); assert.equal(document.body.style.getPropertyValue('top'), '-75px');
  closeSheet(dialog); assert.deepEqual([window.scrollX, window.scrollY], [3, 75]);
});

test('animated exit and rapid reopen retain lock until the actual final close', async () => {
  const { window, document, makeDialog } = environment(); const dialog = makeDialog(); const animations = [];
  dialog.animate = () => { let finish; const animation = { finished: new Promise(resolve => { finish = resolve; }), cancel() {}, finish: () => finish() }; animations.push(animation); return animation; };
  openSheet(dialog); closeSheet(dialog); const obsolete = animations.at(-1);
  assert.equal(window.restores.length, 0); openSheet(dialog); obsolete.finish(); await Promise.resolve();
  assert.equal(dialog.open, true); assert.equal(document.body.style.getPropertyValue('position'), 'fixed');
  closeSheet(dialog); animations.at(-1).finish(); await Promise.resolve();
  assert.equal(dialog.open, false); assert.equal(window.restores.length, 1);
});

test('failed showModal cannot strand the document in a locked state', () => {
  const { document, window, makeDialog } = environment(); const dialog = makeDialog(); dialog.showModal = () => { throw new Error('Not connected'); };
  assert.throws(() => openSheet(dialog), /Not connected/);
  assert.equal(document.body.style.getPropertyValue('position'), 'relative'); assert.equal(window.restores.length, 1);
});

test('touch containment preserves interior scrolling and editors but blocks modal boundary/background pans', () => {
  const { makeDialog, touch } = environment(); const dialog = makeDialog(); openSheet(dialog);
  const inner = { parentElement: dialog, overflow: 'auto', scrollTop: 50, scrollHeight: 500, clientHeight: 100, closest: () => null };
  touch('touchstart', inner, 200); assert.equal(touch('touchmove', inner, 150).prevented, undefined);
  inner.scrollTop = 400; touch('touchstart', inner, 200); assert.equal(touch('touchmove', inner, 150).prevented, true);
  inner.scrollTop = 0; touch('touchstart', inner, 200); assert.equal(touch('touchmove', inner, 250).prevented, true);
  const editor = { parentElement: dialog, closest: () => ({}) }; touch('touchstart', editor, 200); assert.equal(touch('touchmove', editor, 250).prevented, undefined);
  const outside = { closest: () => null }; touch('touchstart', outside, 200); assert.equal(touch('touchmove', outside, 250).prevented, true);
  closeSheet(dialog);
});
