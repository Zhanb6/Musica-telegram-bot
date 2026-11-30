import test from 'node:test';
import assert from 'node:assert/strict';
import { bindBackGesture } from '../player/static/navigation.mjs';
import { bindSheetGestures, openSheet, closeSheet } from '../player/static/sheet_gestures.mjs';

function target() {
  const listeners = new Map();
  return { addEventListener(name, listener) { if (!listeners.has(name)) listeners.set(name, []); listeners.get(name).push(listener); },
    fire(name, values = {}) { const event = { type: name, target: this, cancelable: true, preventDefault() { this.prevented = true; }, stopImmediatePropagation() { this.stopped = true; }, ...values }; for (const listener of listeners.get(name) || []) { listener(event); if (event.stopped) break; } return event; },
    dispatchEvent(event) { this.fire(event.type, event); }, closest() { return null; },
  };
}
function style() {
  const values = new Map(), priorities = new Map();
  return { setProperty(name, value, priority = '') { values.set(name, value); priorities.set(name, priority); },
    getPropertyValue: name => values.get(name) || '', getPropertyPriority: name => priorities.get(name) || '', removeProperty(name) { values.delete(name); priorities.delete(name); },
    get transform() { return values.get('transform') || ''; }, set transform(value) { values.set('transform', value); priorities.delete('transform'); },
  };
}
function element() {
  const node = target(), classes = new Set();
  Object.assign(node, { style: style(), animations: [], classList: { add: value => classes.add(value), remove: value => classes.delete(value), contains: value => classes.has(value) },
    getBoundingClientRect: () => ({ left: 0, right: 390, top: 100, bottom: 844, width: 390, height: 744 }),
    animate(frames, options) { let resolve; const animation = { frames, options, finished: new Promise(done => { resolve = done; }), cancel() { this.cancelled = true; }, finish() { resolve(); } }; node.animations.push(animation); return animation; },
    getAnimations: () => node.animations.filter(animation => !animation.cancelled),
    capture: null, setPointerCapture(id) { this.capture = id; }, hasPointerCapture(id) { return this.capture === id; }, releasePointerCapture() { this.capture = null; },
  });
  return node;
}
function touch(node, name, x, y, extra = {}) {
  const point = { clientX: x, clientY: y, identifier: 1 };
  return node.fire(name, { touches: name === 'touchend' || name === 'touchcancel' ? [] : [point], changedTouches: [point], timeStamp: 1000, ...extra });
}
const tick = async () => { await Promise.resolve(); await Promise.resolve(); };
function pageFixture(options = {}) {
  const surface = target(), page = element(); let identity = 'artist:A', canBack = true, backs = 0, selection = '';
  const window = target(); window.innerWidth = 390; window.getSelection = () => ({ toString: () => selection });
  surface.defaultView = window; page.ownerDocument = { defaultView: window };
  const controller = bindBackGesture(surface, { canGoBack: () => canBack, goBack: () => { backs++; }, getIdentity: () => identity, getTarget: () => page, ...options });
  return { surface, page, controller, set identity(value) { identity = value; }, set canBack(value) { canBack = value; }, set selection(value) { selection = value; }, get backs() { return backs; } };
}

test('page follows horizontal finger and commits once only after exit animation, restoring exact styles', async () => {
  const f = pageFixture(); f.page.style.setProperty('transform', 'scale(1)', 'important');
  touch(f.surface, 'touchstart', 10, 300); const movement = touch(f.surface, 'touchmove', 110, 304);
  assert.equal(movement.prevented, true); assert.equal(f.page.style.transform, 'translateX(100px)'); assert.equal(f.backs, 0);
  touch(f.surface, 'touchend', 110, 304); assert.equal(f.backs, 0);
  const animation = f.page.animations.at(-1); assert.equal(animation.frames[1].transform, 'translateX(390px)');
  animation.finish(); await tick(); assert.equal(f.backs, 1); assert.equal(f.page.style.transform, 'scale(1)'); assert.equal(f.page.style.getPropertyPriority('transform'), 'important'); assert.equal(f.page.classList.contains('page-back-dragging'), false);
  animation.finish(); await tick(); assert.equal(f.backs, 1);
});

test('short intentional edge drag snaps back and suppresses its ghost click without eating a new tap', async () => {
  const f = pageFixture(); touch(f.surface, 'touchstart', 10, 300); touch(f.surface, 'touchmove', 50, 300); touch(f.surface, 'touchend', 50, 300);
  assert.equal(f.page.animations.at(-1).frames[1].transform, 'translateX(0px)');
  assert.equal(f.surface.fire('click', { detail: 1 }).prevented, true);
  f.page.animations.at(-1).finish(); await tick(); assert.equal(f.backs, 0); assert.equal(f.page.style.transform, '');
  touch(f.surface, 'touchstart', 100, 300); assert.equal(f.surface.fire('click', { detail: 1 }).prevented, undefined);
});

test('roots, vertical scrolling, selection and interactive targets never translate or go back', () => {
  const f = pageFixture(); f.canBack = false; touch(f.surface, 'touchstart', 10, 300); touch(f.surface, 'touchmove', 150, 300); touch(f.surface, 'touchend', 150, 300);
  f.canBack = true; touch(f.surface, 'touchstart', 10, 300); assert.equal(touch(f.surface, 'touchmove', 14, 340).prevented, undefined); touch(f.surface, 'touchend', 120, 340);
  f.selection = 'selected title'; touch(f.surface, 'touchstart', 10, 300); touch(f.surface, 'touchmove', 120, 300); touch(f.surface, 'touchend', 120, 300);
  f.selection = ''; touch(f.surface, 'touchstart', 10, 300, { target: { closest: () => ({}) } }); touch(f.surface, 'touchmove', 120, 300); touch(f.surface, 'touchend', 120, 300);
  assert.equal(f.backs, 0); assert.equal(f.page.animations.length, 0); assert.equal(f.page.style.transform, '');
});

test('stale route and explicit cancellation cannot commit after old animation finishes or clobber a newer drag', async () => {
  const f = pageFixture(); touch(f.surface, 'touchstart', 10, 300); touch(f.surface, 'touchmove', 120, 300); touch(f.surface, 'touchend', 120, 300);
  const old = f.page.animations.at(-1); f.identity = 'playlist:B'; old.finish(); await tick(); assert.equal(f.backs, 0); assert.equal(f.page.style.transform, '');
  touch(f.surface, 'touchstart', 10, 300); touch(f.surface, 'touchmove', 120, 300); touch(f.surface, 'touchend', 120, 300);
  const stale = f.page.animations.at(-1); f.controller.cancel(); touch(f.surface, 'touchstart', 10, 300); touch(f.surface, 'touchmove', 60, 300);
  stale.finish(); await tick(); assert.equal(f.page.style.transform, 'translateX(50px)'); assert.equal(f.backs, 0);
  touch(f.surface, 'touchend', 120, 300); f.page.animations.at(-1).finish(); await tick(); assert.equal(f.backs, 1);
});

test('multitouch, pointer loss and reduced motion clean up without phantom navigation', async () => {
  const f = pageFixture(); touch(f.surface, 'touchstart', 10, 300); touch(f.surface, 'touchmove', 100, 300);
  touch(f.surface, 'touchmove', 100, 300, { touches: [{}, {}] }); f.page.animations.at(-1).finish(); await tick(); assert.equal(f.backs, 0);
  f.surface.fire('pointerdown', { pointerType: 'mouse', pointerId: 7, button: 0, clientX: 10, clientY: 300 });
  f.surface.fire('pointermove', { pointerType: 'mouse', pointerId: 7, clientX: 100, clientY: 300 });
  f.surface.fire('lostpointercapture', { pointerType: 'mouse', pointerId: 7 }); f.page.animations.at(-1).finish(); await tick(); assert.equal(f.backs, 0);
  const reduced = pageFixture({ reducedMotion: () => true }); touch(reduced.surface, 'touchstart', 10, 300); touch(reduced.surface, 'touchmove', 110, 300); touch(reduced.surface, 'touchend', 110, 300);
  assert.equal(reduced.backs, 1); assert.equal(reduced.page.animations.length, 0); assert.equal(reduced.page.style.transform, '');
});

function sheetFixture({ editing = false } = {}) {
  const dialog = element(), header = target(), body = target(), content = target(), window = target(); let top = true, selection = '';
  window.getSelection = () => ({ toString: () => selection }); window.getComputedStyle = node => ({ overflowY: node.overflow || '' });
  dialog.ownerDocument = { defaultView: window }; dialog.open = true; dialog.closes = 0;
  dialog.showModal = () => { dialog.open = true; }; dialog.close = () => { dialog.open = false; dialog.closes++; dialog.fire('close'); };
  dialog.querySelector = selector => selector === '.details-header' ? header : body;
  header.contains = node => node === header; body.scrollTop = 0; body.parentElement = dialog; body.overflow = 'auto'; content.parentElement = body;
  bindSheetGestures(dialog, { isTop: () => top, canDrag: target => !editing || header.contains(target) });
  return { dialog, header, body, content, set top(value) { top = value; }, set selection(value) { selection = value; } };
}

test('handled sheet content at top follows downward drag and closes after animation', async () => {
  const f = sheetFixture(); touch(f.dialog, 'touchstart', 160, 300, { target: f.content }); touch(f.dialog, 'touchmove', 162, 450, { target: f.content });
  assert.equal(f.dialog.style.transform, 'translateY(150px)');
  touch(f.dialog, 'touchend', 162, 450, { target: f.content, timeStamp: 1500 }); assert.equal(f.dialog.open, true); assert.equal(f.dialog.classList.contains('sheet-closing'), true);
  assert.equal(f.dialog.animations.at(-1).frames[1].transform, 'translateY(100%)');
  f.dialog.animations.at(-1).finish(); await tick(); assert.equal(f.dialog.closes, 1); assert.equal(f.dialog.style.transform, '');
});

test('body/nested scroll and upward gestures stay native; only header may dismiss above a scrolled body', async () => {
  for (const nested of [false, true]) {
    const f = sheetFixture(); if (nested) { f.content.scrollTop = 20; f.content.overflow = 'auto'; } else f.body.scrollTop = 40;
    touch(f.dialog, 'touchstart', 160, 300, { target: f.content }); const event = touch(f.dialog, 'touchmove', 160, 460, { target: f.content }); touch(f.dialog, 'touchend', 160, 460, { target: f.content });
    assert.equal(event.prevented, undefined); assert.equal(f.dialog.style.transform, ''); assert.equal(f.dialog.closes, 0);
  }
  const f = sheetFixture(); touch(f.dialog, 'touchstart', 160, 300, { target: f.content }); assert.equal(touch(f.dialog, 'touchmove', 160, 200, { target: f.content }).prevented, undefined); touch(f.dialog, 'touchend', 160, 200, { target: f.content }); assert.equal(f.dialog.animations.length, 0);
  f.body.scrollTop = 40; touch(f.dialog, 'touchstart', 160, 120, { target: f.header }); touch(f.dialog, 'touchmove', 160, 270, { target: f.header }); touch(f.dialog, 'touchend', 160, 270, { target: f.header, timeStamp: 1500 }); f.dialog.animations.at(-1).finish(); await tick(); assert.equal(f.dialog.closes, 1);
});

test('sheet edge-right works with scrolled body and finishes horizontally, never jumping down', async () => {
  const f = sheetFixture(); f.body.scrollTop = 100;
  touch(f.dialog, 'touchstart', 10, 300, { target: f.content }); touch(f.dialog, 'touchmove', 120, 302, { target: f.content });
  assert.equal(f.dialog.style.transform, 'translateX(110px)'); touch(f.dialog, 'touchend', 120, 302, { target: f.content });
  assert.equal(f.dialog.animations.at(-1).frames[1].transform, 'translateX(100vw)'); f.dialog.animations.at(-1).finish(); await tick(); assert.equal(f.dialog.closes, 1);
});

test('sheet cancel, multitouch, controls, selection and non-top layer cannot close a dialog', async () => {
  const f = sheetFixture();
  touch(f.dialog, 'touchstart', 160, 300, { target: f.content }); touch(f.dialog, 'touchmove', 160, 340, { target: f.content }); touch(f.dialog, 'touchcancel', 160, 340);
  assert.equal(f.dialog.fire('click', { detail: 1 }).prevented, true); f.dialog.animations.at(-1).finish(); await tick(); assert.equal(f.dialog.closes, 0);
  for (const excluded of [{ closest: () => ({}) }, f.content]) {
    f.selection = excluded === f.content ? 'selected title' : '';
    touch(f.dialog, 'touchstart', 10, 300, { target: excluded }); touch(f.dialog, 'touchmove', 140, 300, { target: excluded }); touch(f.dialog, 'touchend', 140, 300, { target: excluded }); assert.equal(f.dialog.closes, 0);
  }
  f.selection = ''; touch(f.dialog, 'touchstart', 160, 300, { target: f.content }); touch(f.dialog, 'touchmove', 160, 450, { target: f.content }); f.top = false; touch(f.dialog, 'touchend', 160, 450, { target: f.content }); assert.equal(f.dialog.closes, 0); assert.equal(f.dialog.style.transform, '');
});

test('opening another sheet cancels an older drag and rapid close/reopen invalidates its exit', async () => {
  const f = sheetFixture(); touch(f.dialog, 'touchstart', 10, 300, { target: f.content }); touch(f.dialog, 'touchmove', 120, 300, { target: f.content });
  const next = sheetFixture(); next.dialog.open = false; openSheet(next.dialog); assert.equal(f.dialog.style.transform, ''); assert.equal(f.dialog.classList.contains('sheet-dragging'), false);
  closeSheet(next.dialog, { direction: 'right', fromTransform: 'translateX(110px)' }); const closing = next.dialog.animations.at(-1); openSheet(next.dialog); closing.finish(); await tick(); assert.equal(next.dialog.open, true); assert.equal(next.dialog.closes, 0);
});

test('reduced-motion sheet gestures keep direct manipulation but skip exit animation', () => {
  const previous = globalThis.matchMedia; globalThis.matchMedia = () => ({ matches: true });
  try {
    const f = sheetFixture(); touch(f.dialog, 'touchstart', 10, 300, { target: f.content }); touch(f.dialog, 'touchmove', 120, 300, { target: f.content }); touch(f.dialog, 'touchend', 120, 300, { target: f.content });
    assert.equal(f.dialog.closes, 1); assert.equal(f.dialog.animations.length, 0); assert.equal(f.dialog.style.transform, '');
  } finally { globalThis.matchMedia = previous; }
});


test('focused editor does not disable its sheet handle, but content/input-origin drags remain excluded', async () => {
  const f = sheetFixture({ editing: true });
  touch(f.dialog, 'touchstart', 160, 300, { target: f.content }); touch(f.dialog, 'touchmove', 160, 460, { target: f.content }); touch(f.dialog, 'touchend', 160, 460, { target: f.content });
  assert.equal(f.dialog.style.transform, ''); assert.equal(f.dialog.closes, 0);
  touch(f.dialog, 'touchstart', 160, 120, { target: f.header }); touch(f.dialog, 'touchmove', 160, 280, { target: f.header }); touch(f.dialog, 'touchend', 160, 280, { target: f.header, timeStamp: 1500 });
  f.dialog.animations.at(-1).finish(); await tick(); assert.equal(f.dialog.closes, 1);
});


test('opening a new sheet also cancels an older snapback without restoring stale transforms later', async () => {
  const f = sheetFixture(); touch(f.dialog, 'touchstart', 160, 300, { target: f.content }); touch(f.dialog, 'touchmove', 160, 340, { target: f.content }); touch(f.dialog, 'touchend', 160, 340, { target: f.content, timeStamp: 1500 });
  const snapback = f.dialog.animations.at(-1);
  const next = sheetFixture(); next.dialog.open = false; openSheet(next.dialog);
  assert.equal(snapback.cancelled, true); snapback.finish(); await tick(); assert.equal(f.dialog.closes, 0); assert.equal(f.dialog.style.transform, '');
});

test('a coalesced edge release still animates before commit when intermediate moves are unavailable', async () => {
  const f = pageFixture(); touch(f.surface, 'touchstart', 10, 300); touch(f.surface, 'touchend', 120, 300);
  assert.equal(f.backs, 0); assert.equal(f.page.style.transform, 'translateX(110px)'); f.page.animations.at(-1).finish(); await tick(); assert.equal(f.backs, 1); assert.equal(f.page.style.transform, '');
});
