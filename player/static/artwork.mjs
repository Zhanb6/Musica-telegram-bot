export function youtubeCover(id, large = false) {
  if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{11}$/.test(id)) return null;
  return `https://i.ytimg.com/vi/${id}/${large ? 'hqdefault' : 'mqdefault'}.jpg`;
}

// The lock screen shows artwork as it is, so cut the middle square out of the 16:9 frame.
export async function squareCover(id) {
  if (!youtubeCover(id)) return null;
  for (const name of ['hq720', 'mqdefault']) {
    try {
      const image = new Image(); image.crossOrigin = 'anonymous'; image.referrerPolicy = 'no-referrer';
      image.src = `https://i.ytimg.com/vi/${id}/${name}.jpg`;
      await image.decode();
      if (image.naturalWidth < 320) continue; // YouTube answers a missing size with a small grey picture.
      const side = image.naturalHeight, size = Math.min(512, side);
      const canvas = document.createElement('canvas'); canvas.width = canvas.height = size;
      canvas.getContext('2d').drawImage(image, (image.naturalWidth - side) / 2, 0, side, side, 0, 0, size, size);
      return { src: canvas.toDataURL('image/jpeg', .9), sizes: `${size}x${size}` };
    } catch {}
  }
  return null;
}

export function collectionCovers(tracks, artist = null) {
  const seen = new Set();
  return tracks.filter(track => {
    if ((artist !== null && track.artist !== artist) || seen.has(track.id) || !youtubeCover(track.id)) return false;
    seen.add(track.id); return true;
  }).slice(0, 4);
}
