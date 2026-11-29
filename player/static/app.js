import { PlaybackReporter, SerialTransport } from './telemetry.mjs';

const $ = id => document.getElementById(id);
const telegram = window.Telegram?.WebApp;
const state = {
  csrf: null, tracks: [], filtered: [], tab: 'library', period: '7d',
  current: null, audio: null, reporter: null, detachAudio: null, generation: 0,
  seeking: false, statsRequest: 0, lastStatsAt: 0, statsRefresh: null,
};

function icon(name) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.classList.add('icon');
  svg.setAttribute('aria-hidden', 'true');
  const use = document.createElementNS(svg.namespaceURI, 'use');
  use.setAttribute('href', `#i-${name}`);
  svg.append(use);
  return svg;
}

function textElement(tag, className, text) {
  const node = document.createElement(tag);
  node.className = className;
  node.textContent = text;
  return node;
}

function clock(seconds) {
  const value = Math.max(0, Math.floor(Number(seconds) || 0));
  return `${Math.floor(value / 60)}:${String(value % 60).padStart(2, '0')}`;
}

function listeningTime(seconds) {
  const value = Math.max(0, Math.floor(Number(seconds) || 0));
  if (value < 60) return `${value} с`;
  if (value < 3600) return `${Math.floor(value / 60)} мин ${String(value % 60).padStart(2, '0')} с`;
  return `${Math.floor(value / 3600)} ч ${String(Math.floor(value / 60) % 60).padStart(2, '0')} мин`;
}

function plural(value, forms) {
  const n = value % 100;
  return forms[n > 10 && n < 20 ? 2 : value % 10 === 1 ? 0 : value % 10 > 1 && value % 10 < 5 ? 1 : 2];
}

function decorateArt(element, artist) {
  let hue = 0;
  for (const character of artist) hue = (hue * 31 + character.codePointAt(0)) % 360;
  element.style.setProperty('--art-hue', String(hue));
  element.textContent = [...artist.trim()].slice(0, 2).join('').toUpperCase() || '♪';
}

function notice(message) {
  $('notice-text').textContent = message;
  $('notice').hidden = false;
}

function authFailed(message) {
  state.audio?.pause();
  $('app').hidden = true;
  $('now-playing').hidden = true;
  $('gate').hidden = false;
  $('gate-title').textContent = 'Открой плеер в Telegram';
  $('gate-message').textContent = message;
  $('retry-auth').hidden = !telegram?.initData;
  measurePlayer();
}

async function request(path, payload, { keepalive = false } = {}) {
  const headers = {};
  if (payload !== undefined) {
    headers['Content-Type'] = 'application/json';
    if (state.csrf && path !== '/api/auth') headers['X-CSRF-Token'] = state.csrf;
  }
  const response = await fetch(path, {
    method: payload === undefined ? 'GET' : 'POST', headers, credentials: 'same-origin',
    ...(payload === undefined ? {} : { body: JSON.stringify(payload) }), keepalive,
  });
  let body;
  try { body = await response.json(); }
  catch { body = {}; }
  if (!response.ok) {
    const error = new Error(body.error?.message || 'Не удалось подключиться. Попробуй ещё раз.');
    error.status = response.status;
    error.code = body.error?.code;
    error.retryAfter = Number(response.headers.get('Retry-After')) || 0;
    if (response.status === 401 && path !== '/api/auth') {
      authFailed('Сессия закончилась. Открой «🎧 Мой плеер» в боте заново.');
    }
    throw error;
  }
  return body;
}

const transport = new SerialTransport(request);

function renderLibrary() {
  const search = $('search').value.trim().toLocaleLowerCase('ru');
  const artist = $('artist-filter').value;
  state.filtered = state.tracks.filter(track => (
    (!artist || track.artist === artist)
    && (!search || `${track.title} ${track.artist} ${track.performer || ''}`.toLocaleLowerCase('ru').includes(search))
  ));
  const fragment = document.createDocumentFragment();
  for (const track of state.filtered) {
    const row = document.createElement('article');
    row.className = `track-row${track.id === state.current?.id ? ' current' : ''}`;
    row.dataset.trackId = track.id;
    const art = textElement('div', 'track-art', '');
    art.setAttribute('aria-hidden', 'true');
    decorateArt(art, track.artist);
    const copy = document.createElement('div');
    copy.className = 'track-copy';
    copy.append(textElement('span', 'track-title', track.title));
    const details = track.performer || track.artist;
    copy.append(textElement('span', 'track-performer', details));
    const button = document.createElement('button');
    button.className = 'track-action';
    const playing = track.id === state.current?.id && state.audio && !state.audio.paused;
    button.setAttribute('aria-label', `${playing ? 'Пауза' : 'Слушать'}: ${track.title} — ${details}`);
    button.append(icon(playing ? 'pause' : 'play'));
    button.disabled = track.supported === false;
    if (track.supported === false) copy.append(textElement('span', 'unavailable-label', track.reason || 'Аудио пока недоступно'));
    button.addEventListener('click', () => {
      if (state.current?.id === track.id) togglePlay();
      else playTrack(track);
    });
    row.append(art, copy, button);
    fragment.append(row);
  }
  $('track-list').replaceChildren(fragment);
  $('visible-count').textContent = `${state.filtered.length} ${plural(state.filtered.length, ['песня', 'песни', 'песен'])}`;
  $('library-empty').hidden = state.filtered.length > 0;
  const filtered = state.tracks.length > 0;
  $('empty-title').textContent = filtered ? 'Ничего не нашлось' : 'Пока нет музыки';
  $('empty-message').textContent = filtered ? 'Попробуй другое название или выбери всех исполнителей.' : 'Скачай MP3 через бота — песни появятся здесь.';
  $('empty-action').replaceChildren(document.createTextNode(filtered ? 'Сбросить поиск ' : 'Вернуться в бот '), icon('arrow'));
}

function renderPlaybackState() {
  const audio = state.audio;
  const playing = audio && !audio.paused && !audio.ended;
  $('toggle-play').replaceChildren(icon(playing ? 'pause' : 'play'));
  $('toggle-play').setAttribute('aria-label', playing ? 'Пауза' : 'Воспроизвести');
  for (const row of $('track-list').children) {
    const current = row.dataset.trackId === state.current?.id;
    row.classList.toggle('current', current);
    const button = row.querySelector('.track-action');
    if (button && !button.disabled) {
      const track = state.tracks.find(item => item.id === row.dataset.trackId);
      button.replaceChildren(icon(current && playing ? 'pause' : 'play'));
      button.setAttribute('aria-label', `${current && playing ? 'Пауза' : 'Слушать'}: ${track.title} — ${track.performer || track.artist}`);
    }
  }
}

function renderProgress() {
  const audio = state.audio;
  if (!audio) return;
  const duration = Number.isFinite(audio.duration) ? audio.duration : state.current?.duration_seconds || 0;
  $('elapsed').textContent = clock(audio.currentTime);
  $('duration').textContent = clock(duration);
  $('seek').disabled = !(duration > 0);
  $('seek').max = String(duration || 100);
  if (!state.seeking) $('seek').value = String(audio.currentTime || 0);
  $('seek').setAttribute('aria-valuetext', `${clock(audio.currentTime)} из ${clock(duration)}`);
}

function measurePlayer() {
  const height = $('now-playing').hidden ? 0 : $('now-playing').getBoundingClientRect().height;
  document.documentElement.style.setProperty('--player-height', `${height}px`);
}

function setPlayerStatus(text, loading = false) {
  $('player-status').textContent = text;
  $('toggle-play').classList.toggle('loading', loading);
}

function retireAudio() {
  if (!state.audio) return;
  state.reporter?.sample(state.audio.currentTime, state.audio.playbackRate);
  state.reporter?.close(state.audio.currentTime);
  state.detachAudio?.();
  state.audio.pause();
  state.audio.removeAttribute('src');
  state.audio.load();
  state.audio.remove();
}

function playTrack(track) {
  if (!state.csrf || track.supported === false) return;
  retireAudio();
  const generation = ++state.generation;
  state.current = track;
  state.seeking = false;
  const audio = document.createElement('audio');
  audio.preload = 'metadata';
  audio.setAttribute('playsinline', '');
  audio.src = `/api/media/${encodeURIComponent(track.id)}`;
  state.audio = audio;
  $('audio-slot').append(audio);
  const reporter = new PlaybackReporter(track.id, transport, {
    onInactive: () => {
      if (generation !== state.generation) return;
      audio.pause();
      setPlayerStatus('Пауза');
      notice('Воспроизведение открыто в другом окне. Нажми на песню заново, чтобы слушать здесь.');
    },
    onError: error => {
      if (generation !== state.generation || error.status === 401) return;
      notice('Музыка играет, но статистика временно не обновляется. Открой песню заново после восстановления связи.');
    },
    onCredit: () => {
      if (state.tab === 'stats' && Date.now() - state.lastStatsAt > 5000 && !state.statsRefresh) {
        state.statsRefresh = setTimeout(() => { state.statsRefresh = null; loadStats(false); }, 150);
      }
    },
  });
  state.reporter = reporter;
  const listeners = [];
  const listen = (event, operation) => {
    const listener = () => { if (generation === state.generation) operation(); };
    audio.addEventListener(event, listener);
    listeners.push([event, listener]);
  };
  state.detachAudio = () => listeners.forEach(([event, listener]) => audio.removeEventListener(event, listener));
  listen('playing', () => {
    reporter.playing(audio.currentTime);
    setPlayerStatus('Играет');
    renderPlaybackState();
  });
  listen('timeupdate', () => { reporter.sample(audio.currentTime, audio.playbackRate); renderProgress(); });
  listen('loadedmetadata', () => { renderProgress(); measurePlayer(); });
  listen('pause', () => {
    reporter.sample(audio.currentTime, audio.playbackRate);
    reporter.transition('pause', audio.currentTime);
    setPlayerStatus(audio.ended ? 'Конец песни' : 'Пауза');
    renderPlaybackState();
  });
  for (const event of ['waiting', 'stalled']) listen(event, () => {
    if (event === 'stalled' && audio.readyState >= 3) return;
    reporter.sample(audio.currentTime, audio.playbackRate);
    reporter.transition('buffering', audio.currentTime);
    setPlayerStatus('Загрузка…', true);
  });
  listen('seeking', () => {
    reporter.transition('seek', audio.currentTime);
    state.seeking = true;
    setPlayerStatus('Перемотка…');
  });
  listen('seeked', () => {
    state.seeking = false;
    if (!audio.paused && audio.readyState >= 3) reporter.playing(audio.currentTime);
    setPlayerStatus(audio.paused ? 'Пауза' : 'Играет');
    renderProgress();
  });
  listen('ended', () => {
    reporter.sample(audio.currentTime, audio.playbackRate);
    reporter.transition('ended', audio.currentTime);
    setPlayerStatus('Конец песни');
    stepTrack(1, false);
  });
  listen('error', () => {
    reporter.transition('buffering', audio.currentTime);
    setPlayerStatus('Не удалось открыть аудио');
    notice('Не удалось загрузить эту песню. Попробуй снова или выбери другую.');
    renderPlaybackState();
  });
  $('player-title').textContent = track.title;
  $('player-artist').textContent = track.performer || track.artist;
  $('show-track-details').setAttribute('aria-label', `Название и исполнитель целиком: ${track.title} — ${track.performer || track.artist}`);
  updateTrackDetails();
  decorateArt($('player-art'), track.artist);
  $('now-playing').hidden = false;
  $('notice').hidden = true;
  setPlayerStatus('Загрузка аудио…', true);
  renderPlaybackState();
  renderProgress();
  measurePlayer();
  // Keep play() in the original user gesture for iOS webviews.
  audio.play().catch(error => {
    if (generation !== state.generation || error.name === 'AbortError') return;
    setPlayerStatus('Нажми воспроизведение');
    renderPlaybackState();
    if (error.name !== 'NotAllowedError') notice('Не удалось начать воспроизведение. Попробуй ещё раз.');
  });
}

function togglePlay() {
  if (!state.audio || !state.current) return;
  if (state.audio.paused || state.audio.ended) {
    if (state.reporter?.disabled || state.audio.error) { playTrack(state.current); return; }
    state.audio.play().catch(() => notice('Нажми воспроизведение ещё раз.'));
  } else state.audio.pause();
}

function updateTrackDetails() {
  if (!state.current) return;
  $('detail-title').textContent = state.current.title;
  $('detail-artist').textContent = state.current.performer || state.current.artist;
  const duration = Number.isFinite(state.audio?.duration) ? state.audio.duration : state.current.duration_seconds;
  $('detail-duration').textContent = duration ? `Длительность · ${clock(duration)}` : '';
}

function stepTrack(direction, wrap = true) {
  const queue = state.filtered.filter(track => track.supported !== false);
  if (!queue.length) return;
  const current = queue.findIndex(track => track.id === state.current?.id);
  let next = current + direction;
  if (current === -1) next = direction > 0 ? 0 : queue.length - 1;
  if (!wrap && next >= queue.length) { renderPlaybackState(); return; }
  next = (next + queue.length) % queue.length;
  playTrack(queue[next]);
}

function ranking(target, rows, artists = false) {
  const maximum = Math.max(1, ...rows.map(row => Number(row.seconds) || 0));
  const fragment = document.createDocumentFragment();
  rows.slice(0, 15).forEach((row, index) => {
    const item = document.createElement('li');
    item.className = 'ranking-row';
    item.append(textElement('span', 'rank-number', String(index + 1)));
    const copy = document.createElement('div');
    copy.className = 'rank-copy';
    copy.append(textElement('span', 'rank-title', artists ? row.artist : row.title));
    if (!artists) copy.append(textElement('span', 'rank-subtitle', row.artist));
    const bar = document.createElement('div');
    bar.className = 'rank-bar';
    bar.setAttribute('aria-hidden', 'true');
    const fill = document.createElement('span');
    fill.style.width = `${Math.max(0, Math.min(100, Number(row.seconds) / maximum * 100))}%`;
    bar.append(fill); copy.append(bar); item.append(copy);
    item.append(textElement('span', 'rank-time', listeningTime(row.seconds)));
    fragment.append(item);
  });
  target.replaceChildren(fragment);
}

async function loadStats(flush = true) {
  const requestId = ++state.statsRequest;
  const period = state.period;
  $('stats-loading').hidden = false;
  try {
    if (flush && state.audio) {
      state.reporter?.sample(state.audio.currentTime, state.audio.playbackRate);
      state.reporter?.progress();
      await transport.idle();
    }
    const stats = await request(`/api/stats?period=${encodeURIComponent(period)}`);
    if (requestId !== state.statsRequest) return;
    state.lastStatsAt = Date.now();
    $('total-time').textContent = listeningTime(stats.total_seconds);
    const tracks = stats.tracks || [];
    const artists = stats.artists || [];
    const hasHistory = stats.total_seconds > 0;
    $('stat-summary').textContent = hasHistory ? `${tracks.length} ${plural(tracks.length, ['песня', 'песни', 'песен'])} · ${artists.length} ${plural(artists.length, ['исполнитель', 'исполнителя', 'исполнителей'])}` : 'Начни с любимой песни';
    $('stats-empty').hidden = hasHistory;
    $('rankings').hidden = !hasHistory;
    ranking($('track-rankings'), tracks);
    ranking($('artist-rankings'), artists, true);
  } catch (error) {
    if (requestId === state.statsRequest && error.status !== 401) notice(error.message);
  } finally {
    if (requestId === state.statsRequest) $('stats-loading').hidden = true;
  }
}

function switchTab(tab) {
  state.tab = tab;
  $('library-view').hidden = tab !== 'library';
  $('stats-view').hidden = tab !== 'stats';
  document.querySelectorAll('[data-tab]').forEach(button => {
    button.classList.toggle('active', button.dataset.tab === tab);
    if (button.dataset.tab === tab) button.setAttribute('aria-current', 'page');
    else button.removeAttribute('aria-current');
  });
  if (tab === 'stats') loadStats();
}

function updateTelegramInsets() {
  for (const [name, value] of Object.entries(telegram?.contentSafeAreaInset || {})) {
    if (typeof value === 'number') document.documentElement.style.setProperty(`--tg-content-safe-area-inset-${name}`, `${Math.max(0, value)}px`);
  }
  measurePlayer();
}

async function initialize() {
  if (!telegram?.initData) {
    authFailed('Открой «🎧 Мой плеер» в боте Musica. Так плеер получит доступ именно к твоей библиотеке.');
    return;
  }
  $('retry-auth').hidden = true;
  $('gate-title').textContent = 'Открываем библиотеку';
  $('gate-message').textContent = 'Подключаемся к Telegram…';
  try {
    const auth = await request('/api/auth', { initData: telegram.initData });
    state.csrf = auth.csrf;
    const library = await request('/api/library');
    state.tracks = library.tracks || [];
    const artists = [...new Set(state.tracks.map(track => track.artist))].sort((a, b) => a.localeCompare(b, 'ru'));
    $('artist-filter').replaceChildren(new Option('Все исполнители', ''), ...artists.map(artist => new Option(artist, artist)));
    $('library-count').textContent = String(state.tracks.length);
    $('library-description').textContent = `${state.tracks.length} ${plural(state.tracks.length, ['песня', 'песни', 'песен'])} · ${artists.length} ${plural(artists.length, ['исполнитель', 'исполнителя', 'исполнителей'])} · из твоей библиотеки Telegram`;
    $('gate').hidden = true;
    $('app').hidden = false;
    renderLibrary();
  } catch (error) {
    authFailed(error.status === 401 ? 'Не удалось подтвердить сессию. Открой плеер заново кнопкой в боте.' : error.message);
  }
}

$('retry-auth').addEventListener('click', initialize);
$('close-notice').addEventListener('click', () => { $('notice').hidden = true; });
let searchFrame;
$('search').addEventListener('input', () => { cancelAnimationFrame(searchFrame); searchFrame = requestAnimationFrame(renderLibrary); });
$('artist-filter').addEventListener('change', renderLibrary);
$('empty-action').addEventListener('click', () => {
  if (state.tracks.length) { $('search').value = ''; $('artist-filter').value = ''; renderLibrary(); }
  else telegram?.close();
});
$('stats-to-library').addEventListener('click', () => switchTab('library'));
document.querySelectorAll('[data-tab]').forEach(button => button.addEventListener('click', () => switchTab(button.dataset.tab)));
document.querySelectorAll('[data-period]').forEach(button => button.addEventListener('click', () => {
  state.period = button.dataset.period;
  document.querySelectorAll('[data-period]').forEach(item => {
    item.classList.toggle('active', item === button);
    item.setAttribute('aria-pressed', String(item === button));
  });
  loadStats();
}));
$('toggle-play').addEventListener('click', togglePlay);
$('previous').addEventListener('click', () => stepTrack(-1));
$('next').addEventListener('click', () => stepTrack(1));
$('show-track-details').addEventListener('click', () => {
  if (!state.current) return;
  updateTrackDetails();
  $('track-details').showModal();
});
$('close-track-details').addEventListener('click', () => $('track-details').close());
$('seek').addEventListener('input', () => {
  if (!state.audio) return;
  if (!state.seeking) state.reporter?.transition('seek', state.audio.currentTime);
  state.seeking = true;
  $('elapsed').textContent = clock($('seek').value);
});
$('seek').addEventListener('change', () => {
  if (!state.audio || !Number.isFinite(state.audio.duration)) return;
  state.seeking = false;
  state.audio.currentTime = Math.max(0, Math.min(state.audio.duration, Number($('seek').value)));
  if (!state.audio.seeking && !state.audio.paused) state.reporter?.playing(state.audio.currentTime);
});
setInterval(() => {
  if (!state.audio || state.audio.paused || state.audio.seeking || state.audio.readyState < 3) return;
  state.reporter?.sample(state.audio.currentTime, state.audio.playbackRate);
  state.reporter?.progress();
}, 5000);
window.addEventListener('pagehide', () => {
  transport.keepalive = true;
  if (state.audio) {
    state.reporter?.sample(state.audio.currentTime, state.audio.playbackRate);
    state.reporter?.transition('pause', state.audio.currentTime);
  }
});
window.addEventListener('pageshow', () => {
  transport.keepalive = false;
  if (state.audio && !state.audio.paused && state.audio.readyState >= 3) state.reporter?.playing(state.audio.currentTime);
});
new ResizeObserver(measurePlayer).observe($('now-playing'));
window.addEventListener('resize', measurePlayer);
if (telegram) {
  telegram.ready();
  telegram.expand();
  try { telegram.setHeaderColor('#101714'); telegram.setBackgroundColor('#101714'); telegram.setBottomBarColor?.('#19231d'); } catch {}
  telegram.onEvent('contentSafeAreaChanged', updateTelegramInsets);
  telegram.onEvent('viewportChanged', measurePlayer);
  updateTelegramInsets();
}
initialize();
