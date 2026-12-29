// Explicit requests and the automatic library/playlist context are separate.
export const PREFERENCE_LIMIT = 2000;
export function validatePreferences(value, tracks) {
  const valid = new Set(tracks.filter(track => track.supported !== false).map(track => track.id));
  const identities = list => (Array.isArray(list) ? list : []).filter(id => typeof id === 'string' && valid.has(id));
  const allContext = [...new Set(identities(value?.context))];
  const anchor = Math.max(0, allContext.indexOf(value?.contextTrack));
  const start = Math.min(anchor, Math.max(0, allContext.length - PREFERENCE_LIMIT));
  const context = allContext.slice(start, start + PREFERENCE_LIMIT);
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

export function consumeQueuedRequest(preferences, current, index = 0) {
  const id = preferences.queue[index];
  if (id === undefined) return { id: null, fromQueue: true, preferences };
  const contextNext = nextTrackId(preferences.context, preferences.contextTrack || current, { automatic: true, repeat: preferences.repeat === 'all' ? 'all' : 'off' });
  return { id, fromQueue: true, preferences: {
    ...preferences,
    queue: preferences.queue.filter((_, position) => position !== index),
    contextTrack: id === contextNext ? id : preferences.contextTrack,
  } };
}

export function nextPlayback(preferences, current, { direction = 1, automatic = false } = {}) {
  // A deliberate queued request wins over automatic repeat-one as well.
  if (direction > 0 && preferences.queue.length) {
    return consumeQueuedRequest(preferences, current);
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

export function queueRequestIsCurrent(preferences, request, revision) {
  return request.revision === revision && preferences.queue[request.index] === request.id;
}

// Project one finite upcoming pass using the same transitions as actual playback.
export function upcomingPlayback(preferences, current) {
  let pending = { ...preferences, queue: [...preferences.queue], context: [...preferences.context] };
  let cursor = current;
  const upcoming = [];
  for (let index = 0; index < preferences.queue.length; index++) {
    const next = nextPlayback(pending, cursor, { automatic: true });
    if (!next.id) break;
    upcoming.push({ id: next.id, index, repeat: false });
    pending = next.preferences; cursor = next.id;
  }
  const seen = new Set();
  for (let index = 0; index <= pending.context.length; index++) {
    const next = nextPlayback(pending, cursor, { automatic: true });
    if (!next.id || seen.has(next.id)) break;
    const repeat = pending.repeat === 'one';
    upcoming.push({ id: next.id, index: null, repeat });
    if (repeat) break;
    seen.add(next.id);
    pending = { ...next.preferences, contextTrack: next.fromQueue ? next.preferences.contextTrack : next.id };
    cursor = next.id;
  }
  return upcoming;
}

// Move one automatic song of the upcoming list; songs already played stay in front of it.
export function moveUpcoming(preferences, current, from, to) {
  const upcoming = upcomingPlayback(preferences, current).filter(item => item.index === null).map(item => item.id);
  const listed = new Set(upcoming);
  const [id] = upcoming.splice(from, 1);
  upcoming.splice(to, 0, id);
  return [...preferences.context.filter(item => !listed.has(item)), ...upcoming];
}
