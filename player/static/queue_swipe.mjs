// A left swipe removes a queue row; vertical movement stays ordinary scrolling.
export function bindQueueSwipe(container, { canSwipe, onRemove }) {
  let drag = null, suppressUntil = 0;
  const reset = () => {
    const row = drag?.row; drag = null;
    row?.classList.remove('queue-swiping', 'queue-swipe-ready');
    row?.style.removeProperty('transform');
  };
  const ready = distance => -distance >= Math.min(120, drag.width * .35);
  container.addEventListener('pointerdown', event => {
    reset();
    const row = event.target.closest?.('.queue-song');
    if (!row || event.isPrimary === false || event.button !== 0 || event.target.closest('.queue-drag-handle,.queue-actions') || !canSwipe(row)) return;
    drag = { row, id: event.pointerId, x: event.clientX, y: event.clientY, width: row.getBoundingClientRect().width, active: false };
  });
  container.addEventListener('pointermove', event => {
    if (!drag || event.pointerId !== drag.id) return;
    const horizontal = event.clientX - drag.x, vertical = Math.abs(event.clientY - drag.y);
    if (!drag.active) {
      if (vertical > 10 || horizontal > 10) { reset(); return; }
      if (horizontal > -10 || -horizontal < vertical * 1.5) return;
      drag.active = true; drag.row.classList.add('queue-swiping'); drag.row.setPointerCapture?.(event.pointerId);
    }
    drag.row.style.setProperty('transform', `translateX(${Math.min(0, horizontal)}px)`);
    drag.row.classList.toggle('queue-swipe-ready', ready(horizontal));
  });
  container.addEventListener('pointerup', event => {
    if (!drag || event.pointerId !== drag.id) return;
    const { row, active } = drag, remove = active && ready(event.clientX - drag.x) && row.isConnected && canSwipe(row);
    if (active) suppressUntil = performance.now() + 400;
    reset();
    if (remove) onRemove(row);
  });
  container.addEventListener('pointercancel', reset);
  // The end of a swipe is not a tap on the song.
  container.addEventListener('click', event => {
    if (event.detail === 0 || performance.now() > suppressUntil) return;
    event.preventDefault(); event.stopImmediatePropagation();
  }, true);
}
