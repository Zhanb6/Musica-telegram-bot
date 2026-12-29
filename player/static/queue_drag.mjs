// Reorder only from the dedicated handle; ordinary song rows retain scrolling.
export function bindQueueDrag(handle, { index, isCurrent, getTargets, onMove, bottomInset = () => 0 }) {
  const document = handle.ownerDocument;
  const window = document.defaultView;
  let gesture = null;
  let frame = null;
  let highlighted = null;
  const listen = (target, name, callback, options) => {
    target.addEventListener(name, callback, options);
    return () => target.removeEventListener(name, callback, options);
  };
  const cleanups = [];
  let permanent = 0;
  const clearHighlight = () => {
    highlighted?.classList.remove('queue-drag-target', 'queue-drag-after');
    highlighted = null;
  };
  const reset = () => {
    const previous = gesture;
    gesture = null;
    if (frame !== null) window.cancelAnimationFrame(frame);
    frame = null;
    clearHighlight();
    handle.classList.remove('queue-drag-active');
    previous?.row?.classList.remove('queue-drag-row');
    previous?.row?.style?.removeProperty('transform');
    while (cleanups.length > permanent) cleanups.pop()();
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
    const boxes = rows.map(row => {
      const rect = row.element.getBoundingClientRect(), shift = row.element === gesture.row ? gesture.shift : 0;
      return { row, top: rect.top - shift, bottom: rect.bottom - shift };
    });
    const own = boxes.find(box => box.row.element === gesture.row);
    if (own) {
      // The row follows the finger but never leaves its list.
      const wanted = gesture.y - gesture.startY + (gesture.scroller?.scrollTop ?? 0) - gesture.startScroll;
      gesture.shift = Math.max(boxes[0].top - own.top, Math.min(boxes.at(-1).bottom - own.bottom, wanted));
      gesture.row.style?.setProperty('transform', `translateY(${gesture.shift}px)`);
    }
    for (const { row, top, bottom } of boxes) {
      const delta = Math.abs(gesture.y - (top + bottom) / 2);
      if (delta < distance) { distance = delta; candidate = row; }
    }
    gesture.target = candidate?.index ?? index;
    clearHighlight();
    if (candidate && candidate.index !== index) {
      highlighted = candidate.element;
      highlighted.classList.add('queue-drag-target');
      if (candidate.index > index) highlighted.classList.add('queue-drag-after');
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
    return document.scrollingElement ?? null;
  };
  const tick = () => {
    frame = null;
    if (!current()) { reset(); return; }
    if (!gesture.active) return;
    const scroller = gesture.scroller;
    if (scroller?.isConnected !== false && scroller) {
      // The page itself scrolls under the fixed bars.
      const rect = scroller === document.scrollingElement ? { top: 0, bottom: window.innerHeight - bottomInset() } : scroller.getBoundingClientRect();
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
    gesture = { id: event.pointerId, x: event.clientX, y: event.clientY, startY: event.clientY, active: false, target: index, scroller: null, row: null, shift: 0, startScroll: 0 };
    handle.setPointerCapture?.(event.pointerId);
    cleanups.push(listen(document, 'keydown', event => { if (event.key === 'Escape') reset(); }));
    cleanups.push(listen(document, 'visibilitychange', () => { if (document.hidden) reset(); }));
    cleanups.push(listen(window, 'blur', reset));
  };
  const move = event => {
    if (!gesture || event.pointerId !== gesture.id) return;
    event.stopPropagation();
    if (!current()) { reset(); return; }
    const distance = Math.hypot(event.clientX - gesture.x, event.clientY - gesture.startY);
    gesture.y = event.clientY;
    if (distance >= 6 && !gesture.active) {
      gesture.active = true;
      gesture.scroller = findScroller(); gesture.startScroll = gesture.scroller?.scrollTop ?? 0;
      gesture.row = targets().find(row => row.index === index)?.element ?? null; gesture.row?.classList.add('queue-drag-row');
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
  permanent = cleanups.length;
  return () => { reset(); cleanups.splice(0).forEach(cleanup => cleanup()); };
}
