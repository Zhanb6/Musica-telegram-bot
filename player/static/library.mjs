export function artistName(track) {
  return typeof track?.artist === 'string' && track.artist.trim() ? track.artist.trim() : 'Без исполнителя';
}

export function libraryTracks(tracks) {
  return tracks.map(track => ({
    ...track,
    artist: artistName(track),
    title: typeof track.title === 'string' && track.title.trim() ? track.title : 'Без названия',
    performer: typeof track.performer === 'string' ? track.performer : '',
  }));
}

export function groupArtists(tracks, sort = 'recent') {
  const groups = new Map();
  for (const track of tracks) {
    const name = artistName(track);
    if (!groups.has(name)) groups.set(name, { id: name, name, tracks: [] });
    groups.get(name).tracks.push(track);
  }
  const result = [...groups.values()];
  // Recent mode inherits the newest matching track order from the library.
  if (sort !== 'recent') result.sort((a, b) => a.name.localeCompare(b.name, 'ru'));
  return result;
}

export function ownedArtistTopics(tracks, topics = []) {
  const artists = new Set(tracks.map(artistName));
  const special = new Set(['__misc__', '__favorites__', 'без исполнителя', 'без артиста', 'noname', 'избранное']);
  const result = new Map();
  for (const topic of topics) {
    const artist = typeof topic?.artist === 'string' ? topic.artist.trim() : '';
    if (artist && artists.has(artist) && !special.has(artist.toLocaleLowerCase('ru')) && Number.isSafeInteger(topic.thread_id) && topic.thread_id > 0) result.set(artist, topic.thread_id);
  }
  return result;
}
