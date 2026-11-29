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
