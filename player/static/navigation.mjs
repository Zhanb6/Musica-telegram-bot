export function isBackSwipe({ startX, horizontal, vertical, cancelled = false }) {
  return !cancelled && startX >= 0 && startX <= 28 && horizontal >= 64 && horizontal > Math.abs(vertical) * 1.5;
}

export function bindBackGesture(surface, { canGoBack, goBack }) {
  let gesture = null;
  let suppressClickUntil = 0;
  const blocked = target => target.closest('input,textarea,select,a,dialog,#bottom-nav,#now-playing,.row-more,#page-back,#back-to-artists,#back-to-playlists');
  const start = (point, target) => {
    suppressClickUntil = 0;
    gesture = canGoBack() && point.clientX <= 28 && !blocked(target)
      ? { x: point.clientX, y: point.clientY, horizontal: 0, vertical: 0 } : null;
  };
  const move = (point, event) => {
    if (!gesture) return;
    gesture.horizontal = point.clientX - gesture.x;
    gesture.vertical = point.clientY - gesture.y;
    if (Math.abs(gesture.vertical) > 12 && Math.abs(gesture.vertical) >= Math.abs(gesture.horizontal)) { gesture = null; return; }
    if (gesture.horizontal > 12 && gesture.horizontal > Math.abs(gesture.vertical) * 1.5 && event.cancelable) event.preventDefault();
  };
  const finish = (point, event) => {
    if (!gesture) return;
    const swipe = { startX: gesture.x, horizontal: point.clientX - gesture.x, vertical: point.clientY - gesture.y };
    gesture = null;
    if (!canGoBack() || !isBackSwipe(swipe)) return;
    if (event.cancelable) event.preventDefault();
    suppressClickUntil = performance.now() + 400;
    goBack();
  };
  surface.addEventListener('touchstart', event => {
    if (event.touches.length === 1) start(event.touches[0], event.target); else gesture = null;
  }, { passive: true });
  surface.addEventListener('touchmove', event => {
    if (event.touches.length === 1) move(event.touches[0], event); else gesture = null;
  }, { passive: false });
  surface.addEventListener('touchend', event => { if (event.changedTouches.length === 1) finish(event.changedTouches[0], event); }, { passive: false });
  surface.addEventListener('touchcancel', () => { gesture = null; });
  surface.addEventListener('pointerdown', event => {
    if (event.pointerType !== 'touch' && event.button === 0) start(event, event.target);
  });
  surface.addEventListener('pointermove', event => { if (event.pointerType !== 'touch') move(event, event); });
  surface.addEventListener('pointerup', event => { if (event.pointerType !== 'touch') finish(event, event); });
  surface.addEventListener('pointercancel', event => { if (event.pointerType !== 'touch') gesture = null; });
  surface.addEventListener('click', event => {
    if (event.detail && performance.now() < suppressClickUntil) { suppressClickUntil = 0; event.preventDefault(); event.stopImmediatePropagation(); }
  }, true);
}
