// Retain the unobscured viewport across keyboard resizes and device rotation.
export function keyboardViewport(previous, { width, layoutHeight, height, editing, scale = 1, canHaveKeyboard = true }) {
  const baselines = { ...(previous?.baselines || {}) };
  const rotated = previous && Math.abs(width - previous.width) > 80;
  let baseline = previous?.baseline || Math.max(height, layoutHeight);
  if (!editing) baseline = Math.max(height, layoutHeight);
  else if (rotated) {
    baseline = Math.max(layoutHeight, baselines[width] || 0);
    // Some clients resize both viewports to the keyboard. The previous screen
    // width gives the new orientation's unobscured short edge in that case.
    if (previous.keyboardOpen && baseline - height <= 100) baseline = Math.max(baseline, previous.width);
  } else baseline = Math.max(baseline, layoutHeight);
  const zoomed = scale > 1.05;
  const keyboardOpen = Boolean(canHaveKeyboard && editing && (zoomed ? previous?.keyboardOpen : baseline - height > 100));
  if (!editing || (!keyboardOpen && !zoomed)) baselines[width] = baseline;
  return { width, height, baseline, baselines, keyboardOpen };
}


export function keyboardEditorFrame({ height, top = 0, keyboardOpen }) {
  return { compact: Boolean(keyboardOpen && height < 240), top: Math.max(0, top) + 8, maxHeight: Math.max(0, height - 16) };
}
