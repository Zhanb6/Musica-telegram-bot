// Explicit requests and the automatic library/playlist context are separate.
export function validatePreferences(value, tracks) {
  const valid = new Set(tracks.filter(track => track.supported !== false).map(track => track.id));
  const identities = list => (Array.isArray(list) ? list : []).filter(id => typeof id === 'string' && valid.has(id));
  const context = [...new Set(identities(value?.context))];
  return {
    queue: identities(value?.queue),
    context,
    contextTrack: context.includes(value?.contextTrack) ? value.contextTrack : null,
    shuffle: value?.shuffle === true,
    repeat: ['off', 'all', 'one'].includes(value?.repeat) ? value.repeat : 'off',
    sort: ['recent', 'title', 'artist'].includes(value?.sort) ? value.sort : 'recent',
  };
}

export function nextTrackId(queue, current, { direction = 1, automatic = false, repeat = 'off' } = {}) {
  if (!queue.length) return null;
  const index = queue.indexOf(current);
  if (automatic && repeat === 'one' && index >= 0) return current;
  let next = index < 0 ? (direction > 0 ? 0 : queue.length - 1) : index + direction;
  if (next >= queue.length || next < 0) {
    if (automatic && repeat !== 'all') return null;
    next = (next + queue.length) % queue.length;
  }
  return queue[next];
}

export function nextPlayback(preferences, current, { direction = 1, automatic = false } = {}) {
  // A deliberate queued request wins over automatic repeat-one as well.
  if (direction > 0 && preferences.queue.length) {
    return { id: preferences.queue[0], fromQueue: true, preferences: { ...preferences, queue: preferences.queue.slice(1) } };
  }
  if (automatic && preferences.repeat === 'one') return { id: current, fromQueue: true, preferences };
  const id = nextTrackId(preferences.context, preferences.contextTrack || current, { direction, automatic, repeat: preferences.repeat });
  return { id, fromQueue: false, preferences };
}

export function shuffledQueue(queue, current = null, random = Math.random) {
  const rest = queue.filter(id => id !== current);
  for (let i = rest.length - 1; i > 0; i--) {
    const j = Math.min(i, Math.floor(Math.max(0, random()) * (i + 1)));
    [rest[i], rest[j]] = [rest[j], rest[i]];
  }
  return queue.includes(current) ? [current, ...rest] : rest;
}
