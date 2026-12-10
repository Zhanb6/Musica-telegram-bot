export function previewPlayback(preview, current, media, position = media?.currentTime) {
  const isCurrent = Boolean(preview && current && preview.id === current.id && media);
  const duration = isCurrent && Number.isFinite(media.duration) ? media.duration : Number(preview?.duration_seconds) || 0;
  return {
    isCurrent,
    duration: Math.max(0, duration),
    position: isCurrent ? Math.max(0, Number(position) || 0) : 0,
    playing: Boolean(isCurrent && !media.paused && !media.ended),
    canSeek: Boolean(isCurrent && Number.isFinite(media.duration) && media.duration > 0 && media.readyState >= 1),
  };
}
