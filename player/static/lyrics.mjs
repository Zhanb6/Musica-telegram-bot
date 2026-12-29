// Index of the line being sung, or -1 before the first one.
export function activeLyric(lines, position) {
  let low = 0, high = lines.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (lines[middle].time <= position) low = middle + 1; else high = middle;
  }
  return low - 1;
}
