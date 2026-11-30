import { lockDialogScroll, abandonDialogScroll } from './modal_scroll.mjs';

const sheetAnimations = new WeakMap();
let cancelActiveDrag = null;
const reducedMotion = () => globalThis.matchMedia?.('(prefers-reduced-motion: reduce)').matches === true;

function cancelSheetAnimation(dialog) {
  const pending = sheetAnimations.get(dialog);
  sheetAnimations.delete(dialog);
  pending?.animation.cancel();
  dialog.classList.remove('sheet-closing');
  if (pending?.closing) dialog.inert = false;
}

export function openSheet(dialog) {
  cancelActiveDrag?.();
  const wasClosing = sheetAnimations.get(dialog)?.closing;
  if (dialog.open && !wasClosing) return;
  cancelSheetAnimation(dialog);
  lockDialogScroll(dialog);
  if (!dialog.open) { try { dialog.showModal(); } catch (error) { abandonDialogScroll(dialog); throw error; } }
  if (reducedMotion() || !dialog.animate) return;
  const animation = dialog.animate([{ opacity: 0, transform: 'translateY(48px)' }, { opacity: 1, transform: 'translateY(0)' }], { duration: 200, easing: 'cubic-bezier(.2,.8,.2,1)' });
  sheetAnimations.set(dialog, { animation, closing: false });
}

export function closeSheet(dialog, { immediate = false, fromTransform = null, direction = 'down' } = {}) {
  if (!dialog.open) return;
  if (!immediate && sheetAnimations.get(dialog)?.closing) return;
  const visual = globalThis.getComputedStyle?.(dialog);
  const transform = fromTransform || (visual?.transform && visual.transform !== 'none' ? visual.transform : 'translateY(0)');
  const opacity = visual?.opacity || 1;
  dialog.dispatchEvent?.(new Event('sheetclosing'));
  cancelSheetAnimation(dialog);
  if (immediate || reducedMotion() || !dialog.animate) { dialog.close(); return; }
  dialog.classList.add('sheet-closing'); dialog.inert = true;
  const animation = dialog.animate([{ opacity, transform }, { opacity: 0, transform: direction === 'right' ? 'translateX(100vw)' : 'translateY(100%)' }], { duration: 180, easing: 'ease-in' });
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
  const body = dialog.querySelector('.details-body');
  if (!header) return;
  let drag = null;
  let snapback = null;
  let suppressClickUntil = 0;
  const blocked = target => target?.closest?.('button,a,input,textarea,select,[contenteditable="true"],[role="slider"],.queue-drag-handle');
  const selected = () => Boolean(dialog.ownerDocument?.defaultView?.getSelection?.()?.toString());
  const available = (target = drag?.target) => dialog.open && isTop() && canDrag(target) && !dialog.classList.contains('sheet-closing');
  const atTop = target => {
    if (body && body.scrollTop > 1) return false;
    const window = dialog.ownerDocument?.defaultView;
    for (let node = target; node && node !== dialog; node = node.parentElement) {
      if (node.scrollTop > 1 && /(auto|scroll)/.test(window?.getComputedStyle(node).overflowY || '')) return false;
    }
    return true;
  };
  const reset = (animate = false) => {
    const previous = drag; drag = null;
    if (cancelActiveDrag === cancel) cancelActiveDrag = null;
    if (previous?.pointerId !== undefined && dialog.hasPointerCapture?.(previous.pointerId)) dialog.releasePointerCapture(previous.pointerId);
    snapback?.cancel(); snapback = null;
    const transform = dialog.style.transform;
    if (previous) {
      if (previous.transform) dialog.style.setProperty('transform', previous.transform, previous.priority);
      else dialog.style.removeProperty('transform');
    }
    dialog.classList.remove('sheet-dragging');
    if (previous?.active) suppressClickUntil = performance.now() + 450;
    if (animate && previous?.active && transform && available(previous.target) && !reducedMotion() && dialog.animate) {
      const animation = dialog.animate([{ transform }, { transform: previous.transform || 'translate(0px, 0px)' }], { duration: 150, easing: 'cubic-bezier(.2,.8,.2,1)' });
      snapback = animation; cancelActiveDrag = cancel;
      const finished = () => {
        if (snapback !== animation) return;
        snapback = null; if (cancelActiveDrag === cancel) cancelActiveDrag = null; animation.cancel();
      };
      animation.finished.then(finished).catch(finished);
    }
  };
  const cancel = () => reset(false);
  const start = (point, target, time, pointerId) => {
    cancelActiveDrag?.(); reset(false); suppressClickUntil = 0;
    if (!available(target) || blocked(target) || selected()) return;
    const rect = dialog.getBoundingClientRect();
    const inside = !isOutsideSheet(rect, point.clientX, point.clientY);
    const edge = point.clientX >= Math.max(0, rect.left - 28) && point.clientX <= rect.left + 28 && point.clientY >= rect.top && point.clientY <= rect.bottom;
    if (!inside && !edge) return;
    drag = { target, x: point.clientX, y: point.clientY, time, pointerId, active: false, axis: null, edge,
      vertical: inside && (header.contains(target) || atTop(target)),
      height: rect.height, width: rect.width,
      transform: dialog.style.getPropertyValue('transform'), priority: dialog.style.getPropertyPriority('transform'),
    };
    cancelActiveDrag = cancel;
  };
  const move = (point, event) => {
    if (!drag) return;
    if (!available() || selected()) { reset(false); return; }
    const distance = point.clientY - drag.y, horizontal = point.clientX - drag.x;
    if (!drag.active) {
      if (drag.edge && horizontal > 12 && horizontal > Math.abs(distance) * 1.5) drag.axis = 'x';
      else if (drag.vertical && distance > 8 && distance > Math.abs(horizontal) * 1.2) drag.axis = 'y';
      else if (Math.abs(distance) > 12 || Math.abs(horizontal) > 16) { reset(false); return; }
      if (drag.axis) {
        drag.active = true;
        cancelSheetAnimation(dialog);
        dialog.classList.add('sheet-dragging');
        if (drag.pointerId !== undefined) dialog.setPointerCapture?.(drag.pointerId);
      }
    }
    if (!drag.active) return;
    if (event.cancelable) event.preventDefault();
    dialog.style.transform = drag.axis === 'x' ? `translateX(${Math.max(0, horizontal)}px)` : `translateY(${Math.max(0, distance)}px)`;
  };
  const finish = (point, event) => {
    if (!drag) return;
    const distance = point.clientY - drag.y, horizontal = point.clientX - drag.x;
    const direction = drag.axis === 'x' ? 'right' : 'down';
    const dismiss = available() && drag.active && (drag.axis === 'x'
      ? horizontal >= 64 && horizontal > Math.abs(distance) * 1.5
      : shouldDismissSheet({ distance, horizontal, elapsed: event.timeStamp - drag.time, height: drag.height }));
    const fromTransform = dialog.style.transform;
    if (drag.active && event.cancelable) event.preventDefault();
    reset(!dismiss);
    if (dismiss && isTop()) closeSheet(dialog, { fromTransform, direction });
  };
  dialog.addEventListener('touchstart', event => {
    if (event.touches.length === 1) start(event.touches[0], event.target, event.timeStamp);
    else reset(true);
  }, { passive: true });
  dialog.addEventListener('touchmove', event => {
    if (event.touches.length === 1) move(event.touches[0], event); else reset(true);
  }, { passive: false });
  dialog.addEventListener('touchend', event => {
    if (event.touches.length) reset(true);
    else if (event.changedTouches.length === 1) finish(event.changedTouches[0], event);
  }, { passive: false });
  dialog.addEventListener('touchcancel', () => reset(true));
  dialog.addEventListener('pointerdown', event => {
    if (event.pointerType !== 'touch' && event.isPrimary !== false && event.button === 0) start(event, event.target, event.timeStamp, event.pointerId);
  });
  dialog.addEventListener('pointermove', event => { if (event.pointerType !== 'touch' && drag?.pointerId === event.pointerId) move(event, event); });
  dialog.addEventListener('pointerup', event => { if (event.pointerType !== 'touch' && drag?.pointerId === event.pointerId) finish(event, event); });
  for (const name of ['pointercancel', 'lostpointercapture']) dialog.addEventListener(name, event => {
    if (event.pointerType !== 'touch' && drag?.pointerId === event.pointerId) reset(true);
  });
  dialog.addEventListener('sheetclosing', () => reset(false));
  dialog.addEventListener('close', () => { reset(false); cancelSheetAnimation(dialog); });
  dialog.addEventListener('cancel', event => { if (isTop()) { event.preventDefault(); closeSheet(dialog); } });
  dialog.addEventListener('click', event => {
    if (event.detail && performance.now() < suppressClickUntil) { suppressClickUntil = 0; event.preventDefault(); event.stopImmediatePropagation(); return; }
    if (event.target !== dialog || !isTop()) return;
    const rect = dialog.getBoundingClientRect();
    if (isOutsideSheet(rect, event.clientX, event.clientY)) closeSheet(dialog);
  }, true);
  dialog.ownerDocument?.defaultView?.addEventListener('blur', () => reset(false));
  return { cancel };
}
