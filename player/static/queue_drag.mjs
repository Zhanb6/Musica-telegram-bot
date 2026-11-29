// Reorder only from the dedicated handle; ordinary song rows retain scrolling.
export function bindQueueDrag(handle, { index, isCurrent, getTargets, onMove }) {
  const document = handle.ownerDocument;
  const window = document.defaultView;
  let gesture = null;
  let timer = null;
  let frame = null;
  let highlighted = null;
  const listen = (target, name, callback, options) => {
    target.addEventListener(name, callback, options);
    return () => target.removeEventListener(name, callback, options);
  };
  const cleanups = [];
  const clearHighlight = () => {
    highlighted?.classList.remove('queue-drag-target');
    highlighted = null;
  };
  const reset = () => {
    const previous = gesture;
    gesture = null;
    if (timer !== null) window.clearTimeout(timer);
    if (frame !== null) window.cancelAnimationFrame(frame);
    timer = frame = null;
    clearHighlight();
    handle.classList.remove('queue-drag-active');
    if (previous && handle.hasPointerCapture?.(previous.id)) {
      handle.releasePointerCapture(previous.id);
    }
  };
  const current = () => !!gesture && handle.isConnected !== false && isCurrent();
  const targets = () => getTargets().filter(item => item.element?.isConnected !== false && Number.isInteger(item.index));
  const updateTarget = () => {
    if (!current()) { reset(); return; }
    const rows = targets();
    let candidate = null;
    let distance = Infinity;
    for (const row of rows) {
      const rect = row.element.getBoundingClientRect();
      const delta = Math.abs(gesture.y - (rect.top + rect.bottom) / 2);
      if (delta < distance) { distance = delta; candidate = row; }
    }
    gesture.target = candidate?.index ?? index;
    clearHighlight();
    if (candidate && candidate.index !== index) {
      highlighted = candidate.element;
      highlighted.classList.add('queue-drag-target');
    }
  };
  const findScroller = () => {
    let element = handle.parentElement;
    while (element && element !== document.body) {
      if (element.scrollHeight > element.clientHeight + 1) {
        const overflow = window.getComputedStyle?.(element).overflowY;
        if (overflow === 'auto' || overflow === 'scroll') return element;
      }
      element = element.parentElement;
    }
    return null;
  };
  const tick = () => {
    frame = null;
    if (!current()) { reset(); return; }
    if (!gesture.active) return;
    const scroller = gesture.scroller;
    if (scroller?.isConnected !== false && scroller) {
      const rect = scroller.getBoundingClientRect();
      const edge = Math.min(48, (rect.bottom - rect.top) / 4);
      const delta = gesture.y < rect.top + edge ? -Math.min(10, (rect.top + edge - gesture.y) / 4)
        : gesture.y > rect.bottom - edge ? Math.min(10, (gesture.y - rect.bottom + edge) / 4) : 0;
      if (delta) scroller.scrollTop = Math.max(0, Math.min(scroller.scrollHeight - scroller.clientHeight, scroller.scrollTop + delta));
    }
    updateTarget();
    if (gesture?.active) frame = window.requestAnimationFrame(tick);
  };
  const down = event => {
    if (gesture || event.isPrimary === false || event.button !== 0 || !isCurrent()) return;
    event.stopPropagation();
    gesture = { id: event.pointerId, x: event.clientX, y: event.clientY, startY: event.clientY, ready: false, active: false, target: index, scroller: null };
    handle.setPointerCapture?.(event.pointerId);
    timer = window.setTimeout(() => {
      timer = null;
      if (!current()) { reset(); return; }
      gesture.ready = true;
    }, 230);
  };
  const move = event => {
    if (!gesture || event.pointerId !== gesture.id) return;
    event.stopPropagation();
    if (!current()) { reset(); return; }
    const distance = Math.hypot(event.clientX - gesture.x, event.clientY - gesture.startY);
    // Moving before the hold is deliberate scrolling/cancellation, never reorder.
    if (!gesture.ready && distance >= 6) { reset(); return; }
    gesture.y = event.clientY;
    if (gesture.ready && distance >= 6 && !gesture.active) {
      gesture.active = true;
      gesture.scroller = findScroller();
      handle.classList.add('queue-drag-active');
      frame = window.requestAnimationFrame(tick);
    }
    if (gesture.active) {
      if (event.cancelable) event.preventDefault();
      updateTarget();
    }
  };
  const up = event => {
    if (!gesture || event.pointerId !== gesture.id) return;
    event.stopPropagation();
    if (gesture.active) gesture.y = event.clientY;
    if (current() && gesture.active) updateTarget();
    const target = gesture?.target;
    const commit = current() && gesture.active && target !== index && targets().some(row => row.index === target);
    reset();
    if (commit && isCurrent()) onMove(target);
  };
  const cancel = event => { if (gesture && (event.pointerId === undefined || event.pointerId === gesture.id)) reset(); };
  cleanups.push(listen(handle, 'pointerdown', down));
  cleanups.push(listen(handle, 'pointermove', move, { passive: false }));
  cleanups.push(listen(handle, 'pointerup', up));
  cleanups.push(listen(handle, 'pointercancel', cancel));
  cleanups.push(listen(handle, 'lostpointercapture', cancel));
  cleanups.push(listen(handle, 'click', event => { event.preventDefault(); event.stopPropagation(); }));
  cleanups.push(listen(document, 'keydown', event => { if (event.key === 'Escape') reset(); }));
  cleanups.push(listen(document, 'visibilitychange', () => { if (document.hidden) reset(); }));
  cleanups.push(listen(window, 'blur', reset));
  return () => { reset(); cleanups.splice(0).forEach(cleanup => cleanup()); };
}
