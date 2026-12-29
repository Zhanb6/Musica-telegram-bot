const YOUTUBE_HOSTS = new Set(['youtube.com', 'www.youtube.com', 'm.youtube.com', 'music.youtube.com', 'youtu.be', 'www.youtu.be']);

export function discoveryTarget(value) {
  const query = value.trim();
  const youtubeWithoutScheme = /^(?:(?:www|m|music)\.)?(?:youtube\.com|youtu\.be)(?:\/|$)/i.test(query);
  const looksLikeLink = youtubeWithoutScheme || /^[a-z][a-z\d+.-]*:/i.test(query) || /^www\./i.test(query);
  if (!looksLikeLink) return { kind: 'search', query };
  let url;
  try { url = new URL(youtubeWithoutScheme || /^www\./i.test(query) ? `https://${query}` : query); }
  catch { throw new Error('Не удалось прочитать ссылку. Вставь полную ссылку на песню YouTube.'); }
  if (!['https:', 'http:'].includes(url.protocol) || !YOUTUBE_HOSTS.has(url.hostname.toLowerCase()) || url.username || url.password || url.port) {
    throw new Error('Поддерживаются ссылки на песни YouTube. Вставь ссылку youtube.com или youtu.be.');
  }
  // Keep the selected video exactly; the server validates and normalizes it.
  return { kind: 'link', url: url.href };
}

// Several songs may be listed with semicolons or pasted one per line.
export function searchQueries(value) {
  if (discoveryIdentity(value)) return [value.trim()];
  return [...new Set(value.split(/[;\n]/).map(query => query.trim()).filter(Boolean))];
}

export function discoveryIdentity(value) {
  try {
    const target = discoveryTarget(value);
    if (target.kind !== 'link') return null;
    const url = new URL(target.url);
    const parts = url.pathname.split('/').filter(Boolean);
    const id = url.hostname.endsWith('youtu.be') ? parts[0] : url.pathname === '/watch' ? url.searchParams.get('v') : ['shorts', 'embed', 'live'].includes(parts[0]) ? parts[1] : null;
    return typeof id === 'string' && /^[A-Za-z0-9_-]{11}$/.test(id) ? id : null;
  } catch { return null; }
}

const LETTERS = { ё: 'e', ж: 'j', х: 'h', ц: 'ts', ч: 'kh', ш: 'sh', щ: 'sh', ъ: '', ь: '', ю: 'iu', я: 'ia', y: 'i', q: 'k', c: 'k', w: 'v', x: 'ks' };
[...'абвгдезийклмнопрстуфыэіқңғәөұүһ'].forEach((letter, index) => { LETTERS[letter] = 'abvgdeziiklmnoprstufieikngaouuh'[index]; });

// Lowercase words with Cyrillic and Latin spellings folded together.
function searchWords(value) {
  const text = value.normalize('NFC').toLocaleLowerCase('ru').replaceAll('ph', 'f').replaceAll('zh', 'j');
  return [...text].map(letter => LETTERS[letter] ?? letter).join('').match(/[\p{L}\p{N}]+/gu) || [];
}

export function matchesSearch(track, query) {
  const text = searchWords(`${track.title} ${track.artist} ${track.performer || ''}`);
  return searchWords(query).every(word => text.some(candidate => candidate.startsWith(word)));
}

export function localSearchTracks(tracks, query) {
  if (query.trim().length < 2 || !searchWords(query).length) return [];
  return tracks.filter(track => track.hidden !== true && !track.duplicate_of && matchesSearch(track, query));
}

function recentSearches(value) {
  return [...new Map((Array.isArray(value) ? value : []).filter(query => typeof query === 'string' && query.trim().length >= 2 && query.trim().length <= 300).map(query => [query.trim().toLocaleLowerCase('ru'), query.trim()])).values()].slice(0, 8);
}

export function readSearchRecents(storage, userId) {
  if (!/^\d+$/.test(String(userId))) return [];
  try { return recentSearches(JSON.parse(storage?.getItem(`musica.search.v1.${userId}`))); } catch { return []; }
}

export function clearSearches(storage, userId) {
  try { storage?.removeItem(`musica.search.v1.${userId}`); } catch {}
  return [];
}

export function rememberSearch(storage, userId, query, previous = []) {
  const next = recentSearches([query, ...previous.filter(item => typeof item !== 'string' || item.trim().toLocaleLowerCase('ru') !== query.trim().toLocaleLowerCase('ru'))]);
  if (/^\d+$/.test(String(userId))) { try { storage?.setItem(`musica.search.v1.${userId}`, JSON.stringify(next)); } catch {} }
  return next;
}
