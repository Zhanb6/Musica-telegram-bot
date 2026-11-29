export function shouldDismissSheet({ distance, horizontal = 0, elapsed, height, cancelled = false }) {
  if (cancelled || distance < 32 || Math.abs(horizontal) > distance * .8) return false;
  return distance >= Math.min(120, height * .24) || (distance >= 48 && distance / Math.max(1, elapsed) >= .65);
}

export function isOutsideSheet(rect, x, y) {
  return x < rect.left || x > rect.right || y < rect.top || y > rect.bottom;
}

export function bindSheetGestures(dialog, { isTop, canDrag }) {
  const header = dialog.querySelector('.details-header');
  let drag = null;
  let snapback = null;
  const reduceMotion = () => window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  const reset = animate => {
    const previous = drag; drag = null;
    if (previous && header.hasPointerCapture?.(previous.id)) header.releasePointerCapture(previous.id);
    const transform = dialog.style.transform;
    dialog.style.removeProperty('transform');
    dialog.classList.remove('sheet-dragging');
    snapback?.cancel(); snapback = null;
    if (animate && transform && !reduceMotion() && dialog.open && dialog.animate) {
      snapback = dialog.animate([{ transform }, { transform: 'translateY(0px)' }], { duration: 140, easing: 'ease-out' });
    }
  };
  header.addEventListener('pointerdown', event => {
    if (!isTop() || !canDrag() || event.isPrimary === false || event.button !== 0 || event.target.closest('button,a,input,textarea,select')) return;
    reset(false);
    drag = { id: event.pointerId, x: event.clientX, y: event.clientY, time: event.timeStamp, active: false };
  });
  header.addEventListener('pointermove', event => {
    if (!drag || drag.id !== event.pointerId) return;
    const distance = event.clientY - drag.y;
    const horizontal = event.clientX - drag.x;
    if (!drag.active && distance > 6 && distance > Math.abs(horizontal) * 1.2) {
      drag.active = true;
      dialog.getAnimations?.().forEach(animation => animation.cancel());
      dialog.classList.add('sheet-dragging');
      header.setPointerCapture?.(event.pointerId);
    }
    if (!drag.active) return;
    if (event.cancelable) event.preventDefault();
    dialog.style.transform = `translateY(${Math.max(0, distance)}px)`;
  });
  header.addEventListener('pointerup', event => {
    if (!drag || drag.id !== event.pointerId) return;
    const dismiss = drag.active && shouldDismissSheet({ distance: event.clientY - drag.y, horizontal: event.clientX - drag.x, elapsed: event.timeStamp - drag.time, height: dialog.getBoundingClientRect().height });
    reset(!dismiss);
    if (dismiss && isTop()) dialog.close();
  });
  header.addEventListener('pointercancel', () => reset(true));
  header.addEventListener('lostpointercapture', () => { if (drag) reset(true); });
  dialog.addEventListener('close', () => reset(false));
  dialog.addEventListener('click', event => {
    if (event.target !== dialog || !isTop()) return;
    const rect = dialog.getBoundingClientRect();
    if (isOutsideSheet(rect, event.clientX, event.clientY)) dialog.close();
  });
}
