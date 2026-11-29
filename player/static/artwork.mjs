export function youtubeCover(id, large = false) {
  if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{11}$/.test(id)) return null;
  return `https://i.ytimg.com/vi/${id}/${large ? 'hqdefault' : 'mqdefault'}.jpg`;
}


export function collectionCovers(tracks, artist = null) {
  const seen = new Set();
  return tracks.filter(track => {
    if ((artist !== null && track.artist !== artist) || seen.has(track.id) || !youtubeCover(track.id)) return false;
    seen.add(track.id); return true;
  }).slice(0, 4);
}
