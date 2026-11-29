function resumeRecord(value, tracks) {
  if (!value || typeof value.track_id !== 'string' || !Number.isFinite(value.position) || value.position < 0) return null;
  const track = tracks.find(track => track.id === value.track_id && !track.hidden && track.supported !== false);
  if (!track) return null;
  const duration = Number.isFinite(value.duration) && value.duration > 0 ? value.duration : Number(track.duration_seconds) > 0 ? Number(track.duration_seconds) : null;
  return { ...value, duration, position: duration ? Math.min(value.position, duration) : value.position };
}

export function ownedResume(value, tracks) {
  const record = resumeRecord(value, tracks);
  return !record || record.completed || (record.duration && record.position >= record.duration - .5) ? null : record;
}

export function readResume(storage, userId, tracks) {
  try { return resumeRecord(JSON.parse(storage?.getItem(`musica.resume.v1.${userId}`)), tracks); } catch { return null; }
}

export function writeResume(storage, userId, value) {
  if (!/^\d+$/.test(String(userId))) return;
  try { storage?.setItem(`musica.resume.v1.${userId}`, JSON.stringify(value)); } catch {}
}

export function newestResume(remote, local, tracks) {
  const server = resumeRecord(remote, tracks), device = resumeRecord(local, tracks);
  const newest = !server ? device : !device ? server : Date.parse(device.updated_at) > Date.parse(server.updated_at) ? device : server;
  return ownedResume(newest, tracks);
}

export function playbackFailure(error) {
  if (error?.name === 'NotAllowedError') return { kind: 'policy', message: 'Нажми ▶, чтобы разрешить воспроизведение.' };
  const messages = { 1: 'Загрузка прервана. Попробуй ещё раз.', 2: 'Не удалось загрузить аудио. Проверь соединение и повтори.', 3: 'Не удалось прочитать этот аудиофайл. Попробуй ещё раз.', 4: 'Аудио недоступно или формат не поддерживается.' };
  return { kind: 'media', message: messages[error?.code] || 'Не удалось открыть аудио. Попробуй ещё раз.' };
}
