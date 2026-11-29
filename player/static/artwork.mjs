export function youtubeCover(id, large = false) {
  if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{11}$/.test(id)) return null;
  return `https://i.ytimg.com/vi/${id}/${large ? 'hqdefault' : 'mqdefault'}.jpg`;
}
