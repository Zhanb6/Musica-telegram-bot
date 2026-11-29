import test from 'node:test';
import assert from 'node:assert/strict';
import { keyboardViewport, keyboardEditorFrame } from '../player/static/viewport.mjs';

const portrait = { width: 390, layoutHeight: 844, height: 844, editing: false };

test('keyboard remains detected across portrait to landscape rotation, then closes while focused', () => {
  let state = keyboardViewport(null, portrait);
  state = keyboardViewport(state, { ...portrait, editing: true, height: 500 });
  assert.equal(state.keyboardOpen, true);
  state = keyboardViewport(state, { width: 844, layoutHeight: 390, height: 180, editing: true });
  assert.equal(state.keyboardOpen, true);
  assert.equal(state.baseline, 390);
  state = keyboardViewport(state, { width: 844, layoutHeight: 390, height: 390, editing: true });
  assert.equal(state.keyboardOpen, false);
});

test('rotation cycles retain a known unobscured baseline instead of replacing it with keyboard height', () => {
  let state = keyboardViewport(null, portrait);
  state = keyboardViewport(state, { ...portrait, editing: true, height: 500 });
  state = keyboardViewport(state, { width: 844, layoutHeight: 180, height: 180, editing: true });
  assert.equal(state.keyboardOpen, true);
  state = keyboardViewport(state, { width: 390, layoutHeight: 500, height: 500, editing: true });
  assert.equal(state.keyboardOpen, true);
  assert.equal(state.baseline, 844);
  state = keyboardViewport(state, { ...portrait, editing: true });
  assert.equal(state.keyboardOpen, false);
});

test('stable orientation height updates preserve keyboard state without requiring focus changes', () => {
  let state = keyboardViewport(null, portrait);
  state = keyboardViewport(state, { ...portrait, editing: true, height: 500 });
  state = keyboardViewport(state, { ...portrait, editing: true, height: 470 });
  assert.equal(state.baseline, 844);
  assert.equal(state.keyboardOpen, true);
  assert.equal(keyboardViewport(state, { ...portrait, height: 470 }).keyboardOpen, false);
});

test('pinch zoom and desktop window resizing do not masquerade as a newly opened keyboard', () => {
  const state = keyboardViewport(null, portrait);
  assert.equal(keyboardViewport(state, { ...portrait, height: 500, editing: true, scale: 1.7 }).keyboardOpen, false);
  assert.equal(keyboardViewport(state, { ...portrait, height: 500, editing: true, canHaveKeyboard: false }).keyboardOpen, false);
});


test('tiny landscape editor frame remains inside visible viewport including Safari offset', () => {
  for (const [height, top] of [[86, 74], [90, 74], [180, 0]]) {
    const frame = keyboardEditorFrame({ height, top, keyboardOpen: true });
    assert.equal(frame.compact, true);
    assert.ok(frame.top >= top);
    assert.ok(frame.top + frame.maxHeight <= top + height);
    assert.ok(frame.maxHeight >= 70); // One horizontal 48px editor row plus padding/border.
  }
  assert.equal(keyboardEditorFrame({ height: 500, top: 0, keyboardOpen: true }).compact, false);
  assert.equal(keyboardEditorFrame({ height: 90, top: 74, keyboardOpen: false }).compact, false);
});
