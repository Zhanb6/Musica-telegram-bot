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
