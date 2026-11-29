import { lockDialogScroll, abandonDialogScroll } from './modal_scroll.mjs';

const sheetAnimations = new WeakMap();
const reducedMotion = () => globalThis.matchMedia?.('(prefers-reduced-motion: reduce)').matches === true;

function cancelSheetAnimation(dialog) {
  const pending = sheetAnimations.get(dialog);
  sheetAnimations.delete(dialog);
  pending?.animation.cancel();
  dialog.classList.remove('sheet-closing');
  if (pending?.closing) dialog.inert = false;
}

export function openSheet(dialog) {
  const wasClosing = sheetAnimations.get(dialog)?.closing;
  if (dialog.open && !wasClosing) return;
  cancelSheetAnimation(dialog);
  lockDialogScroll(dialog);
  if (!dialog.open) { try { dialog.showModal(); } catch (error) { abandonDialogScroll(dialog); throw error; } }
  if (reducedMotion() || !dialog.animate) return;
  const animation = dialog.animate([{ opacity: 0, transform: 'translateY(48px)' }, { opacity: 1, transform: 'translateY(0)' }], { duration: 200, easing: 'cubic-bezier(.2,.8,.2,1)' });
  sheetAnimations.set(dialog, { animation, closing: false });
}

export function closeSheet(dialog, { immediate = false, fromTransform = null } = {}) {
  if (!dialog.open) return;
  if (!immediate && sheetAnimations.get(dialog)?.closing) return;
  dialog.dispatchEvent?.(new Event('sheetclosing'));
  const visual = globalThis.getComputedStyle?.(dialog);
  const transform = fromTransform || (visual?.transform && visual.transform !== 'none' ? visual.transform : 'translateY(0)');
  const opacity = visual?.opacity || 1;
  cancelSheetAnimation(dialog);
  if (immediate || reducedMotion() || !dialog.animate) { dialog.close(); return; }
  dialog.classList.add('sheet-closing'); dialog.inert = true;
  const animation = dialog.animate([{ opacity, transform }, { opacity: 0, transform: 'translateY(100%)' }], { duration: 180, easing: 'ease-in' });
  const pending = { animation, closing: true };
  sheetAnimations.set(dialog, pending);
  animation.finished.then(() => {
    if (sheetAnimations.get(dialog) !== pending) return;
    sheetAnimations.delete(dialog); dialog.classList.remove('sheet-closing'); dialog.inert = false; dialog.close();
  }).catch(() => {});
}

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
    const fromTransform = dialog.style.transform;
    reset(!dismiss);
    if (dismiss && isTop()) closeSheet(dialog, { fromTransform });
  });
  header.addEventListener('pointercancel', () => reset(true));
  header.addEventListener('lostpointercapture', () => { if (drag) reset(true); });
  dialog.addEventListener('close', () => { reset(false); cancelSheetAnimation(dialog); });
  dialog.addEventListener('cancel', event => { if (isTop()) { event.preventDefault(); closeSheet(dialog); } });
  dialog.addEventListener('click', event => {
    if (event.target !== dialog || !isTop()) return;
    const rect = dialog.getBoundingClientRect();
    if (isOutsideSheet(rect, event.clientX, event.clientY)) closeSheet(dialog);
  });
}
