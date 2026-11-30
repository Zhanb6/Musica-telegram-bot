export function isBackSwipe({ startX, horizontal, vertical, cancelled = false }) {
  return !cancelled && startX >= 0 && startX <= 28 && horizontal >= 64 && horizontal > Math.abs(vertical) * 1.5;
}

export function bindBackGesture(surface, {
  canGoBack, goBack, getIdentity = () => null, getTarget = () => null,
  reducedMotion = () => globalThis.matchMedia?.('(prefers-reduced-motion: reduce)').matches === true,
}) {
  let gesture = null;
  let pending = null;
  let suppressClickUntil = 0;
  const blocked = target => target?.closest?.('input,textarea,select,a,dialog,[contenteditable="true"],[role="slider"],#bottom-nav,#now-playing,.row-more,#page-back,#back-to-artists,#back-to-playlists');
  const current = drag => canGoBack() && drag.identity === getIdentity();
  const restore = drag => {
    if (!drag?.element) return;
    if (drag.transform) drag.element.style.setProperty('transform', drag.transform, drag.priority);
    else drag.element.style.removeProperty('transform');
    drag.element.classList.remove('page-back-dragging');
  };
  const release = drag => {
    if (drag?.pointerId !== undefined && drag.element?.hasPointerCapture?.(drag.pointerId)) drag.element.releasePointerCapture(drag.pointerId);
  };
  const cleanupPending = () => {
    const old = pending; pending = null;
    old?.animation?.cancel(); restore(old?.drag);
  };
  const settle = (drag, commit) => {
    const finish = () => {
      if (pending?.drag !== drag) return;
      pending = null; animation?.cancel(); restore(drag);
      if (commit && current(drag)) goBack();
    };
    let animation = null;
    pending = { drag, animation };
    if (drag.active && drag.element?.animate && !reducedMotion()) {
      const end = commit ? `translateX(${drag.width}px)` : (drag.transform || 'translateX(0px)');
      animation = drag.element.animate([{ transform: drag.element.style.transform }, { transform: end }], {
        duration: commit ? 170 : 150, easing: commit ? 'cubic-bezier(.3,0,.8,.4)' : 'cubic-bezier(.2,.8,.2,1)', fill: 'forwards',
      });
      pending.animation = animation;
      animation.finished.then(finish).catch(() => { if (pending?.drag === drag) { pending = null; restore(drag); } });
    } else finish();
  };
  const cancel = ({ animate = false } = {}) => {
    const old = gesture; gesture = null;
    release(old); cleanupPending();
    if (!old) return;
    if (old.active) suppressClickUntil = performance.now() + 450;
    if (animate && current(old)) settle(old, false); else restore(old);
  };
  const start = (point, target, pointerId) => {
    cancel(); suppressClickUntil = 0;
    if (!canGoBack() || point.clientX < 0 || point.clientX > 28 || blocked(target) || surface.defaultView?.getSelection?.()?.toString()) return;
    const element = getTarget();
    gesture = { x: point.clientX, y: point.clientY, identity: getIdentity(), element, pointerId, active: false,
      transform: element?.style.getPropertyValue('transform') || '', priority: element?.style.getPropertyPriority('transform') || '',
      width: Math.max(element?.ownerDocument?.defaultView?.innerWidth || 0, element?.getBoundingClientRect().width || 0),
    };
  };
  const move = (point, event) => {
    const drag = gesture;
    if (!drag) return;
    if (!current(drag)) { cancel(); return; }
    const horizontal = point.clientX - drag.x, vertical = point.clientY - drag.y;
    if (!drag.active && Math.abs(vertical) > 12 && Math.abs(vertical) >= Math.abs(horizontal)) { cancel(); return; }
    if (!drag.active && horizontal > 12 && horizontal > Math.abs(vertical) * 1.5) {
      drag.active = true; drag.element?.classList.add('page-back-dragging');
      if (drag.pointerId !== undefined) drag.element?.setPointerCapture?.(drag.pointerId);
    }
    if (!drag.active) return;
    if (event.cancelable) event.preventDefault();
    if (drag.element) drag.element.style.transform = `translateX(${Math.max(0, Math.min(drag.width, horizontal))}px)`;
  };
  const finish = (point, event) => {
    const drag = gesture;
    if (!drag) return;
    gesture = null; release(drag);
    if (!current(drag)) { restore(drag); return; }
    const commit = isBackSwipe({ startX: drag.x, horizontal: point.clientX - drag.x, vertical: point.clientY - drag.y });
    if (commit && !drag.active && drag.element) {
      drag.active = true; drag.element.classList.add('page-back-dragging');
      drag.element.style.transform = `translateX(${Math.min(drag.width, point.clientX - drag.x)}px)`;
    }
    if (drag.active || commit) {
      if (event.cancelable) event.preventDefault();
      suppressClickUntil = performance.now() + 450;
      settle(drag, commit);
    } else restore(drag);
  };
  surface.addEventListener('touchstart', event => {
    if (event.touches.length === 1) start(event.touches[0], event.target); else cancel({ animate: true });
  }, { passive: true });
  surface.addEventListener('touchmove', event => {
    if (event.touches.length === 1) move(event.touches[0], event); else cancel({ animate: true });
  }, { passive: false });
  surface.addEventListener('touchend', event => {
    if (event.touches.length) cancel({ animate: true });
    else if (event.changedTouches.length === 1) finish(event.changedTouches[0], event);
  }, { passive: false });
  surface.addEventListener('touchcancel', () => cancel({ animate: true }));
  surface.addEventListener('pointerdown', event => {
    if (event.pointerType !== 'touch' && event.button === 0 && event.isPrimary !== false) start(event, event.target, event.pointerId);
  });
  surface.addEventListener('pointermove', event => { if (event.pointerType !== 'touch' && gesture?.pointerId === event.pointerId) move(event, event); });
  surface.addEventListener('pointerup', event => { if (event.pointerType !== 'touch' && gesture?.pointerId === event.pointerId) finish(event, event); });
  for (const name of ['pointercancel', 'lostpointercapture']) surface.addEventListener(name, event => {
    if (event.pointerType !== 'touch' && gesture?.pointerId === event.pointerId) cancel({ animate: true });
  });
  surface.addEventListener('click', event => {
    if (event.detail && performance.now() < suppressClickUntil) { suppressClickUntil = 0; event.preventDefault(); event.stopImmediatePropagation(); }
  }, true);
  surface.addEventListener('visibilitychange', () => { if (surface.hidden) cancel(); });
  surface.defaultView?.addEventListener('blur', () => cancel());
  return { cancel };
}
