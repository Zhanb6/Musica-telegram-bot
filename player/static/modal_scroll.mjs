const dialogs = new Set();
const observed = new WeakSet();
const guardedDocuments = new WeakSet();
let locked = null;

export function pageScrollPosition() {
  if (locked) return { x: locked.x, y: locked.y };
  return { x: globalThis.window?.scrollX || 0, y: globalThis.window?.scrollY || 0 };
}

export function scrollPageTo(position) {
  if (!locked) { globalThis.window?.scrollTo(position); return; }
  if (Number.isFinite(position.left)) locked.x = position.left;
  if (Number.isFinite(position.top)) locked.y = position.top;
  locked.body.style.setProperty('top', `${-locked.y}px`, 'important');
  locked.body.style.setProperty('left', `${-locked.x}px`, 'important');
}

function setLockedStyle(style, property, value) {
  locked.styles.push({ style, property, value: style.getPropertyValue(property), priority: style.getPropertyPriority(property) });
  style.setProperty(property, value, 'important');
}

function releaseIfClosed() {
  for (const dialog of dialogs) if (!dialog.open) dialogs.delete(dialog);
  if (!locked || dialogs.size) return;
  const previous = locked; locked = null;
  for (const saved of previous.styles) {
    if (saved.value) saved.style.setProperty(saved.property, saved.value, saved.priority);
    else saved.style.removeProperty(saved.property);
  }
  previous.window.scrollTo({ left: previous.x, top: previous.y, behavior: 'instant' });
}

function guardTouchScroll(document) {
  if (guardedDocuments.has(document)) return;
  guardedDocuments.add(document);
  let previous = null;
  document.addEventListener('touchstart', event => {
    previous = event.touches.length === 1 ? { x: event.touches[0].clientX, y: event.touches[0].clientY } : null;
  }, { passive: true });
  document.addEventListener('touchmove', event => {
    if (!locked || !previous || event.touches.length !== 1) return;
    const point = event.touches[0], dy = point.clientY - previous.y, dx = point.clientX - previous.x;
    previous = { x: point.clientX, y: point.clientY };
    if (Math.abs(dx) > Math.abs(dy) || !dy) return;
    const target = event.target;
    if (target.closest?.('input,textarea,select,[contenteditable="true"],.details-header')) return;
    const top = [...dialogs].filter(dialog => dialog.open).at(-1);
    if (top?.contains(target)) {
      for (let node = target; node && node !== top.parentElement; node = node.parentElement) {
        const overflow = locked.window.getComputedStyle(node).overflowY;
        if (/(auto|scroll)/.test(overflow) && node.scrollHeight > node.clientHeight + 1 &&
            (dy > 0 ? node.scrollTop > 0 : node.scrollTop + node.clientHeight < node.scrollHeight - 1)) return;
      }
    }
    if (event.cancelable) event.preventDefault();
  }, { passive: false });
  for (const name of ['touchend', 'touchcancel']) document.addEventListener(name, () => { previous = null; }, { passive: true });
}

export function lockDialogScroll(dialog) {
  const document = dialog.ownerDocument || globalThis.document;
  if (!document?.body || !document.defaultView) return;
  if (!locked) {
    const window = document.defaultView, body = document.body;
    const width = body.getBoundingClientRect().width;
    locked = { document, window, body, x: window.scrollX || 0, y: window.scrollY || 0, styles: [] };
    setLockedStyle(document.documentElement.style, 'overflow', 'hidden');
    setLockedStyle(document.documentElement.style, 'overscroll-behavior', 'none');
    setLockedStyle(body.style, 'position', 'fixed');
    setLockedStyle(body.style, 'top', `${-locked.y}px`);
    setLockedStyle(body.style, 'left', `${-locked.x}px`);
    setLockedStyle(body.style, 'right', 'auto');
    setLockedStyle(body.style, 'width', `${width}px`);
    setLockedStyle(body.style, 'overflow', 'hidden');
    setLockedStyle(body.style, 'overscroll-behavior', 'none');
  }
  dialogs.add(dialog);
  guardTouchScroll(document);
  if (!observed.has(dialog)) {
    observed.add(dialog);
    dialog.addEventListener('close', releaseIfClosed);
  }
}

export function abandonDialogScroll(dialog) {
  dialogs.delete(dialog); releaseIfClosed();
}
