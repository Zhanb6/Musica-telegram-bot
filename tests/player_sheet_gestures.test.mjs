import test from 'node:test';
import assert from 'node:assert/strict';
import { shouldDismissSheet, isOutsideSheet } from '../player/static/sheet_gestures.mjs';

test('clear downward header drag or deliberate downward flick dismisses the sheet', () => {
  assert.equal(shouldDismissSheet({ distance: 140, horizontal: 5, elapsed: 500, height: 844 }), true);
  assert.equal(shouldDismissSheet({ distance: 65, horizontal: 2, elapsed: 80, height: 844 }), true);
});

test('tap, short movement, horizontal swipe, upward movement and cancellation never dismiss', () => {
  for (const value of [
    { distance: 0, elapsed: 1 }, { distance: 20, elapsed: 20 },
    { distance: 70, elapsed: 500 }, { distance: 140, horizontal: 200, elapsed: 100 },
    { distance: -140, elapsed: 100 }, { distance: 200, elapsed: 100, cancelled: true },
  ]) assert.equal(shouldDismissSheet({ height: 844, ...value }), false);
});

test('only points outside the actual sheet rectangle are backdrop dismissals', () => {
  const rect = { left: 10, right: 310, top: 300, bottom: 844 };
  assert.equal(isOutsideSheet(rect, 100, 200), true);
  assert.equal(isOutsideSheet(rect, 5, 500), true);
  assert.equal(isOutsideSheet(rect, 100, 500), false);
  assert.equal(isOutsideSheet(rect, 10, 300), false);
});

test('animated sheet close is top-layer native close after finish, rapid reopen invalidates old close', async () => {
  const { openSheet, closeSheet } = await import('../player/static/sheet_gestures.mjs');
  const animations = [];
  const classes = new Set();
  const dialog = { open: false, closes: 0, classList: { add: name => classes.add(name), remove: name => classes.delete(name) },
    showModal() { this.open = true; }, close() { this.open = false; this.closes++; },
    animate(frames, options) { let finish; const animation = { frames, options, finished: new Promise(resolve => { finish = resolve; }), cancel() { this.cancelled = true; }, finish: () => finish() }; animations.push(animation); return animation; },
  };
  openSheet(dialog); assert.equal(dialog.open, true); assert.equal(animations[0].options.duration, 200);
  closeSheet(dialog); const firstClose = animations.at(-1);
  assert.equal(dialog.open, true); assert.equal(classes.has('sheet-closing'), true);
  openSheet(dialog); assert.equal(firstClose.cancelled, true);
  firstClose.finish(); await Promise.resolve();
  assert.equal(dialog.open, true); assert.equal(dialog.closes, 0);
  closeSheet(dialog); animations.at(-1).finish(); await Promise.resolve();
  assert.equal(dialog.open, false); assert.equal(dialog.closes, 1);
  openSheet(dialog); closeSheet(dialog, { immediate: true });
  assert.equal(dialog.open, false); assert.equal(dialog.closes, 2);
});

test('reduced motion bypasses both sheet animations', async () => {
  const { openSheet, closeSheet } = await import('../player/static/sheet_gestures.mjs');
  const old = globalThis.matchMedia;
  globalThis.matchMedia = () => ({ matches: true });
  try {
    const dialog = { open: false, classList: { remove() {} }, showModal() { this.open = true; }, close() { this.open = false; }, animate() { throw new Error('Motion should be bypassed'); } };
    openSheet(dialog); assert.equal(dialog.open, true); closeSheet(dialog); assert.equal(dialog.open, false);
  } finally { globalThis.matchMedia = old; }
});
