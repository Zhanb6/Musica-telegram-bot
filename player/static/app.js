import { PlaybackReporter, SerialTransport } from './telemetry.mjs';
import { discoveryTarget } from './discovery.mjs';
import { validatePreferences, nextPlayback, shuffledQueue } from './preferences.mjs';

const $ = id => document.getElementById(id);
const telegram = window.Telegram?.WebApp;
const BOT_LAUNCH_URL = 'https://t.me/Musica_Downloadbot?start=player';
const state = {
  csrf: null, tracks: [], filtered: [], tab: 'library', period: '7d',
  current: null, currentFromQueue: false, audio: null, reporter: null, detachAudio: null, generation: 0,
  seeking: false, statsRequest: 0, lastStatsAt: 0, statsRefresh: null,
  userId: null, preferences: { queue: [], context: [], contextTrack: null, shuffle: false, repeat: 'off', sort: 'recent' },
  favorites: new Set(), onlyFavorites: false, playlists: [], selectedPlaylist: null, searchRequest: 0, addJobs: new Map(),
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

function authFailed(message, title = 'Открой плеер через бота') {
  state.audio?.pause();
  $('app').hidden = true;
  $('now-playing').hidden = true;
  $('gate').hidden = false;
  $('gate-title').textContent = title;
  $('gate-message').textContent = message;
  $('open-bot').hidden = false;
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

function trackRow(track, queue = state.filtered, playlistId = null, preserveOrder = false) {
  const row = document.createElement('article');
  row.className = `track-row${track.id === state.current?.id ? ' current' : ''}`;
  row.dataset.trackId = track.id;
  const art = textElement('div', 'track-art', '');
  art.setAttribute('aria-hidden', 'true');
  decorateArt(art, track.artist);
  const copy = document.createElement('div');
  copy.className = 'track-copy';
  copy.append(textElement('span', 'track-title', track.title));
  copy.append(textElement('span', 'track-performer', track.performer || track.artist));
  if (state.favorites.has(track.id)) copy.append(textElement('span', 'favorite-label', '♥ Избранное'));
  const controls = document.createElement('div');
  controls.className = 'row-controls';
  const play = document.createElement('button');
  play.className = 'track-action';
  const playing = track.id === state.current?.id && state.audio && !state.audio.paused;
  play.setAttribute('aria-label', `${playing ? 'Пауза' : 'Слушать'}: ${track.title} — ${track.performer || track.artist}`);
  play.append(icon(playing ? 'pause' : 'play'));
  play.disabled = track.supported === false;
  if (track.supported === false) copy.append(textElement('span', 'unavailable-label', track.reason || 'Аудио пока недоступно'));
  play.addEventListener('click', () => {
    if (state.current?.id === track.id) togglePlay();
    else { setContext(queue.map(item => item.id), !preserveOrder, track.id); playTrack(track); }
  });
  const more = document.createElement('button');
  more.className = 'icon-button row-more';
  more.setAttribute('aria-label', `Действия: ${track.title}`);
  more.setAttribute('aria-haspopup', 'dialog');
  more.append(icon('more'));
  more.addEventListener('click', () => openTrackActions(track, playlistId));
  controls.append(play, more);
  row.append(art, copy, controls);
  return row;
}

function renderLibrary() {
  const search = $('search').value.trim().toLocaleLowerCase('ru');
  const artist = $('artist-filter').value;
  state.filtered = state.tracks.filter(track => (
    (!artist || track.artist === artist)
    && (!state.onlyFavorites || state.favorites.has(track.id))
    && (!search || `${track.title} ${track.artist} ${track.performer || ''}`.toLocaleLowerCase('ru').includes(search))
  ));
  if (state.preferences.sort === 'recent') {
    state.filtered.sort((a, b) => (Date.parse(b.added_at) || 0) - (Date.parse(a.added_at) || 0));
  } else {
    const key = state.preferences.sort;
    state.filtered.sort((a, b) => a[key].localeCompare(b[key], 'ru') || a.title.localeCompare(b.title, 'ru'));
  }
  const fragment = document.createDocumentFragment();
  for (const track of state.filtered) fragment.append(trackRow(track));
  $('track-list').replaceChildren(fragment);
  $('visible-count').textContent = `${state.filtered.length} ${plural(state.filtered.length, ['песня', 'песни', 'песен'])}`;
  $('library-empty').hidden = state.filtered.length > 0;
  const filtered = state.tracks.length > 0;
  $('empty-title').textContent = state.onlyFavorites && !search && !artist ? 'Сохрани любимые песни' : filtered ? 'Ничего не нашлось' : 'Пока нет музыки';
  $('empty-message').textContent = state.onlyFavorites ? 'Нажми ··· у песни и добавь её в избранное.' : filtered ? 'Попробуй другое название или выбери всех исполнителей.' : 'Найди и добавь первую песню во вкладке «Поиск».';
  $('empty-action').replaceChildren(document.createTextNode(filtered ? 'Сбросить фильтры ' : 'Найти музыку '), icon('arrow'));
}

function renderPlaybackState() {
  const audio = state.audio;
  const playing = audio && !audio.paused && !audio.ended;
  $('toggle-play').replaceChildren(icon(playing ? 'pause' : 'play'));
  $('toggle-play').setAttribute('aria-label', playing ? 'Пауза' : 'Воспроизвести');
  for (const row of document.querySelectorAll('#track-list .track-row, #playlist-tracks .track-row, #action-content .track-row')) {
    const current = row.dataset.trackId === state.current?.id;
    row.classList.toggle('current', current);
    const button = row.querySelector('.track-action');
    if (button && !button.disabled) {
      const track = state.tracks.find(item => item.id === row.dataset.trackId);
      if (!track) continue;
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

function playTrack(track, fromQueue = false) {
  if (!state.csrf || track.supported === false) return;
  retireAudio();
  const generation = ++state.generation;
  state.current = track;
  state.currentFromQueue = fromQueue;
  if (!fromQueue) state.preferences.contextTrack = track.id;
  savePreferences();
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
    stepTrack(1, true);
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
    if (state.reporter?.disabled || state.audio.error) { playTrack(state.current, state.currentFromQueue); return; }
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

function stepTrack(direction, automatic = false) {
  const preferences = validatePreferences(state.preferences, state.tracks);
  const next = nextPlayback(preferences, state.current?.id, { direction, automatic });
  state.preferences = next.preferences;
  savePreferences();
  const track = state.tracks.find(item => item.id === next.id);
  if (track) playTrack(track, next.fromQueue);
  else renderPlaybackState();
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
  for (const name of ['library', 'discover', 'playlists', 'stats']) $(`${name}-view`).hidden = tab !== name;
  document.querySelectorAll('[data-tab]').forEach(button => {
    button.classList.toggle('active', button.dataset.tab === tab);
    if (button.dataset.tab === tab) button.setAttribute('aria-current', 'page');
    else button.removeAttribute('aria-current');
  });
  if (tab === 'stats') loadStats();
  if (tab === 'playlists') renderPlaylists();
}

function updateTelegramInsets() {
  // The two insets describe different layers: device cutouts and Telegram controls.
  for (const edge of ['top', 'bottom', 'left', 'right']) {
    const safe = Number(telegram?.safeAreaInset?.[edge]) || 0;
    const content = Number(telegram?.contentSafeAreaInset?.[edge]) || 0;
    document.documentElement.style.setProperty(`--player-safe-${edge}`, `${Math.max(0, safe) + Math.max(0, content)}px`);
  }
  measurePlayer();
}

async function initialize() {
  if (!telegram?.initData) {
    const insideTelegram = telegram?.platform && telegram.platform !== 'unknown';
    authFailed(
      insideTelegram
        ? 'Этот способ запуска не передал данные входа. Нажми «Открыть через бота», затем нажми Listen! в чате бота или кнопку плеера в его сообщении.'
        : 'В браузере библиотека закрыта. Нажми «Открыть через бота», затем нажми Listen! в чате бота или кнопку плеера в его сообщении.',
      insideTelegram ? 'Нужен запуск через бота' : 'Открой плеер в Telegram',
    );
    return;
  }
  $('retry-auth').hidden = true;
  $('open-bot').hidden = true;
  $('gate-title').textContent = 'Открываем библиотеку';
  $('gate-message').textContent = 'Подключаемся к Telegram…';
  try {
    const auth = await request('/api/auth', { initData: telegram.initData });
    state.csrf = auth.csrf;
    state.userId = String(auth.user.id);
    await refreshLibrary();
    restorePreferences();
    const [favorites, playlists] = await Promise.all([request('/api/favorites'), request('/api/playlists')]);
    state.favorites = new Set(favorites.track_ids);
    state.playlists = playlists.playlists;
    $('sort-order').value = state.preferences.sort;
    renderPreferences();
    $('gate').hidden = true;
    $('app').hidden = false;
    $('return-to-chat').hidden = !telegram || telegram.platform === 'unknown';
    renderLibrary();
  } catch (error) {
    authFailed(error.status === 401 ? 'Не удалось подтвердить сессию. Открой плеер заново кнопкой в боте.' : error.message);
  }
}

function preferenceKey() { return `musica.player.v2.${state.userId}`; }

function savePreferences() {
  if (!state.userId) return;
  try { localStorage.setItem(preferenceKey(), JSON.stringify(state.preferences)); } catch {}
}

function restorePreferences() {
  let value;
  try { value = JSON.parse(localStorage.getItem(preferenceKey())); } catch {}
  state.preferences = validatePreferences(value, state.tracks);
}

function setContext(ids, applyShuffle = false, current = null) {
  if (applyShuffle && state.preferences.shuffle) ids = shuffledQueue(ids, current);
  state.preferences = validatePreferences({ ...state.preferences, context: ids, contextTrack: current }, state.tracks);
  savePreferences();
}

function setManualQueue(ids) {
  state.preferences = validatePreferences({ ...state.preferences, queue: ids }, state.tracks);
  savePreferences();
}

function renderPreferences() {
  $('shuffle').setAttribute('aria-pressed', String(state.preferences.shuffle));
  $('repeat').textContent = `Повтор: ${{off: 'выкл.', all: 'все', one: 'песня'}[state.preferences.repeat]}`;
  $('repeat').setAttribute('aria-label', `${$('repeat').textContent}. Нажми, чтобы изменить режим`);
}

async function refreshLibrary() {
  const library = await request('/api/library');
  state.tracks = library.tracks || [];
  if (state.tracks.some(track => typeof track.favorite === 'boolean')) state.favorites = new Set(state.tracks.filter(track => track.favorite).map(track => track.id));
  const artistValue = $('artist-filter').value;
  const artists = [...new Set(state.tracks.map(track => track.artist))].sort((a, b) => a.localeCompare(b, 'ru'));
  $('artist-filter').replaceChildren(new Option('Все исполнители', ''), ...artists.map(artist => new Option(artist, artist)));
  if (artists.includes(artistValue)) $('artist-filter').value = artistValue;
  $('library-count').textContent = String(state.tracks.length);
  $('library-description').textContent = `${state.tracks.length} ${plural(state.tracks.length, ['песня', 'песни', 'песен'])} · ${artists.length} ${plural(artists.length, ['исполнитель', 'исполнителя', 'исполнителей'])} · из твоей библиотеки Telegram`;
  state.preferences = validatePreferences(state.preferences, state.tracks);
  renderLibrary();
  renderPlaylists();
}

function actionButton(label, operation, className = 'menu-action') {
  const button = textElement('button', className, label);
  button.type = 'button';
  button.addEventListener('click', async () => {
    button.disabled = true;
    try { await operation(); }
    catch (error) { actionError(error.message); }
    finally { button.disabled = false; }
  });
  return button;
}

function actionError(message) {
  if (!$('action-dialog').open) { notice(message); return; }
  let error = $('action-error');
  if (!error) {
    error = textElement('p', 'action-error', '');
    error.id = 'action-error'; error.setAttribute('role', 'alert');
    $('action-content').prepend(error);
  }
  error.textContent = message;
}

function openActions(title) {
  $('track-details').close();
  $('action-title').textContent = title;
  $('action-content').replaceChildren();
  if (!$('action-dialog').open) $('action-dialog').showModal();
  $('action-body').scrollTop = 0;
  return $('action-content');
}

function openTrackActions(track, playlistId = null) {
  const content = openActions(track.title);
  content.append(textElement('p', 'secondary', track.performer || track.artist));
  content.append(actionButton(state.favorites.has(track.id) ? '♥ Убрать из избранного' : '♡ Добавить в избранное', async () => {
    const result = await request('/api/favorites', { track_id: track.id, favorite: !state.favorites.has(track.id) });
    state.favorites = new Set(result.track_ids);
    renderLibrary(); renderPlaylists(); openTrackActions(track, playlistId);
  }));
  if (track.supported !== false) content.append(actionButton('＋ Добавить в очередь', () => {
    setManualQueue([...state.preferences.queue, track.id]);
    openQueue();
  }));
  content.append(actionButton('＋ Добавить в плейлист', () => choosePlaylist(track)));
  if (playlistId) content.append(actionButton('Убрать из этого плейлиста', async () => {
    const playlist = state.playlists.find(item => item.id === playlistId);
    if (!playlist) return;
    await updatePlaylist(playlist, { track_ids: playlist.track_ids.filter(id => id !== track.id) });
    $('action-dialog').close(); renderPlaylists();
  }));
}

function choosePlaylist(track) {
  const content = openActions('Добавить в плейлист');
  content.append(textElement('p', 'secondary', track.title));
  if (!state.playlists.length) content.append(textElement('p', 'secondary', 'Создай первый плейлист для этой песни.'));
  for (const playlist of state.playlists) {
    const present = playlist.track_ids.includes(track.id);
    const button = actionButton(`${present ? '✓ ' : '＋ '}${playlist.name}`, async () => {
      await updatePlaylist(playlist, { track_ids: [...playlist.track_ids, track.id] });
      choosePlaylist(track); renderPlaylists();
    });
    button.disabled = present;
    content.append(button);
  }
  content.append(actionButton('＋ Новый плейлист', () => playlistNameForm(null, track)));
}

async function updatePlaylist(playlist, changes) {
  const result = await request(`/api/playlists/${encodeURIComponent(playlist.id)}`, changes);
  state.playlists = state.playlists.map(item => item.id === playlist.id ? result.playlist : item);
  return result.playlist;
}

function playlistNameForm(playlist = null, track = null) {
  const content = openActions(playlist ? 'Название плейлиста' : 'Новый плейлист');
  const form = document.createElement('form'); form.className = 'name-form';
  const label = textElement('label', 'secondary', 'Название');
  const input = document.createElement('input');
  input.type = 'text'; input.required = true; input.maxLength = 100; input.value = playlist?.name || '';
  input.autocomplete = 'off'; label.append(input);
  const submit = textElement('button', 'primary-button', 'Сохранить'); submit.type = 'submit';
  form.append(label, submit); content.append(form);
  form.addEventListener('submit', async event => {
    event.preventDefault(); const name = input.value.trim(); if (!name) { input.focus(); return; }
    submit.disabled = true;
    try {
      let result;
      if (playlist) result = await updatePlaylist(playlist, { name });
      else {
        result = (await request('/api/playlists', { name })).playlist;
        state.playlists.push(result);
      }
      state.selectedPlaylist = result.id;
      if (track) await updatePlaylist(result, { track_ids: [...result.track_ids, track.id] });
      $('action-dialog').close(); switchTab('playlists');
    } catch (error) { actionError(error.message); }
    finally { submit.disabled = false; }
  });
  input.focus();
}

function renderPlaylists() {
  const fragment = document.createDocumentFragment();
  if (!state.playlists.length) fragment.append(textElement('p', 'section-description', 'Пока нет плейлистов. Создай подборку для дороги, отдыха или тренировок.'));
  for (const playlist of state.playlists) {
    const button = document.createElement('button'); button.className = 'playlist-card';
    button.classList.toggle('selected', playlist.id === state.selectedPlaylist);
    button.setAttribute('aria-pressed', String(playlist.id === state.selectedPlaylist));
    button.append(icon('list'), textElement('strong', '', playlist.name), textElement('span', 'secondary', `${playlist.track_ids.length} ${plural(playlist.track_ids.length, ['песня', 'песни', 'песен'])}`));
    button.addEventListener('click', () => { state.selectedPlaylist = playlist.id; renderPlaylists(); });
    fragment.append(button);
  }
  $('playlist-list').replaceChildren(fragment);
  const playlist = state.playlists.find(item => item.id === state.selectedPlaylist);
  $('playlist-content').hidden = !playlist;
  if (!playlist) return;
  $('playlist-title').textContent = playlist.name;
  const tracks = playlist.track_ids.map(id => state.tracks.find(track => track.id === id)).filter(Boolean);
  $('playlist-play').disabled = !tracks.some(track => track.supported !== false);
  $('playlist-tracks').replaceChildren(...tracks.map(track => trackRow(track, tracks, playlist.id)));
  if (!tracks.length) $('playlist-tracks').append(textElement('p', 'section-description', 'Добавляй песни через меню ··· в библиотеке.'));
}

function openQueue() {
  const content = openActions('Очередь воспроизведения');
  if (state.current) {
    content.append(textElement('p', 'eyebrow', 'СЕЙЧАС ИГРАЕТ'));
    content.append(textElement('p', 'queue-current', `${state.current.title} — ${state.current.performer || state.current.artist}`));
  }
  content.append(textElement('p', 'eyebrow', 'ДАЛЕЕ ПО ТВОЕМУ ВЫБОРУ'));
  content.append(textElement('p', 'secondary', 'Эти песни играют первыми, в порядке добавления. Они имеют приоритет перед повтором одной песни.'));
  const tracks = state.preferences.queue.map(id => state.tracks.find(track => track.id === id)).filter(Boolean);
  if (!tracks.length) content.append(textElement('p', 'section-description', 'Очередь пуста. Нажми ··· рядом с песней и «Добавить в очередь».'));
  tracks.forEach((track, index) => {
    const entry = document.createElement('div'); entry.className = 'queue-entry';
    entry.append(actionButton(`▶ ${track.title}`, () => {
      setManualQueue(state.preferences.queue.filter((_, position) => position !== index));
      playTrack(track, true); openQueue();
    }));
    entry.append(textElement('p', 'secondary', track.performer || track.artist));
    const controls = document.createElement('div'); controls.className = 'queue-actions';
    for (const [label, delta] of [['↑ Выше', -1], ['↓ Ниже', 1]]) {
      const button = actionButton(label, () => {
        const ids = [...state.preferences.queue];
        [ids[index], ids[index + delta]] = [ids[index + delta], ids[index]];
        setManualQueue(ids); openQueue();
      }, 'chip');
      button.disabled = index + delta < 0 || index + delta >= tracks.length;
      controls.append(button);
    }
    controls.append(actionButton('Убрать', () => { setManualQueue(state.preferences.queue.filter((_, position) => position !== index)); openQueue(); }, 'chip'));
    entry.append(controls); content.append(entry);
  });
  const context = state.preferences.context;
  if (context.length) {
    content.append(textElement('p', 'eyebrow queue-context-label', 'ЗАТЕМ — ИЗ ТЕКУЩЕЙ ПОДБОРКИ'));
    content.append(textElement('p', 'secondary', `${context.length} ${plural(context.length, ['песня', 'песни', 'песен'])} из библиотеки или плейлиста. Поиск и фильтры не меняют уже начатую подборку.`));
    const anchor = context.indexOf(state.preferences.contextTrack);
    for (const id of context.slice(anchor + 1, anchor + 6)) {
      const track = state.tracks.find(item => item.id === id);
      if (track) content.append(textElement('p', 'queue-context-track', `${track.title} — ${track.artist}`));
    }
  }
}

function renderDiscover() {
  const content = document.createDocumentFragment();
  for (const result of state.searchResults || []) {
    const row = document.createElement('article'); row.className = 'discovery-row';
    const copy = document.createElement('div'); copy.className = 'track-copy';
    copy.append(textElement('span', 'track-title', result.title), textElement('span', 'track-performer', result.artist));
    if (result.duration_seconds) copy.append(textElement('span', 'secondary', clock(result.duration_seconds)));
    const inLibrary = state.tracks.some(track => track.id === result.id);
    const pending = state.addJobs.has(result.url);
    const button = textElement('button', 'chip', inLibrary ? '✓ В библиотеке' : pending ? 'Добавляем…' : '＋ Добавить');
    button.disabled = inLibrary || pending;
    button.setAttribute('aria-label', `${button.textContent}: ${result.title}`);
    button.addEventListener('click', () => addMusic(result));
    row.append(copy, button); content.append(row);
  }
  $('discover-results').replaceChildren(content);
}

async function searchMusic(event) {
  event.preventDefault();
  const query = $('discover-query').value.trim(); if (query.length < 2) return;
  const requestId = ++state.searchRequest;
  try {
    const target = discoveryTarget(query);
    if (target.kind === 'link') {
      state.searchResults = []; renderDiscover();
      $('discover-status').textContent = 'Добавляем песню по этой ссылке YouTube…';
      await addMusic({ url: target.url, title: 'Песня по ссылке YouTube' });
      return;
    }
    $('discover-status').textContent = 'Ищем музыку…';
    const data = await request(`/api/search?q=${encodeURIComponent(query)}`);
    if (requestId !== state.searchRequest) return;
    state.searchResults = data.results || []; renderDiscover();
    $('discover-status').textContent = state.searchResults.length ? 'Выбери песню и нажми «Добавить».' : 'Ничего не нашлось. Попробуй другое название или ссылку YouTube.';
  } catch (error) { if (requestId === state.searchRequest) $('discover-status').textContent = error.message; }
}

async function addMusic(result) {
  if (state.addJobs.has(result.url)) return;
  state.addJobs.set(result.url, true); renderDiscover();
  $('discover-status').textContent = `${result.title}: отправляем на добавление…`;
  try {
    let { job } = await request('/api/library/add', { url: result.url });
    const deadline = Date.now() + 15 * 60 * 1000;
    while (job.status !== 'done' && job.status !== 'error') {
      $('discover-status').textContent = `${result.title}: ${job.message || 'Добавляем в библиотеку…'}`;
      if (Date.now() > deadline) throw new Error('Добавление продолжается на сервере. Обнови библиотеку чуть позже.');
      await new Promise(resolve => setTimeout(resolve, 1500));
      ({ job } = await request(`/api/jobs/${encodeURIComponent(job.id)}`));
    }
    if (job.status === 'error') throw new Error(job.message || 'Не удалось добавить песню. Попробуй ещё раз.');
    await refreshLibrary();
    $('discover-status').textContent = `Добавлено: ${result.title}. Песня уже в библиотеке.`;
  } catch (error) { $('discover-status').textContent = error.message; }
  finally { state.addJobs.delete(result.url); renderDiscover(); }
}

$('retry-auth').addEventListener('click', initialize);
$('open-bot').addEventListener('click', event => {
  if (typeof telegram?.openTelegramLink !== 'function') return;
  try {
    telegram.openTelegramLink(BOT_LAUNCH_URL);
    event.preventDefault();
  } catch {
    // The ordinary HTTPS link remains usable when the Telegram SDK is absent
    // or its host does not support opening Telegram links.
  }
});
$('return-to-chat').addEventListener('click', () => {
  try { if (telegram?.isFullscreen) telegram.exitFullscreen?.(); telegram?.enableVerticalSwipes?.(); } catch {}
  $('chat-hint').hidden = false;
  setTimeout(() => { $('chat-hint').hidden = true; }, 8000);
});
$('favorites-filter').addEventListener('click', () => {
  state.onlyFavorites = !state.onlyFavorites;
  $('favorites-filter').setAttribute('aria-pressed', String(state.onlyFavorites)); renderLibrary();
});
$('sort-order').addEventListener('change', () => { state.preferences.sort = $('sort-order').value; savePreferences(); renderLibrary(); });
$('create-playlist').addEventListener('click', () => playlistNameForm());
$('playlist-rename').addEventListener('click', () => playlistNameForm(state.playlists.find(item => item.id === state.selectedPlaylist)));
$('playlist-play').addEventListener('click', () => {
  const playlist = state.playlists.find(item => item.id === state.selectedPlaylist); if (!playlist) return;
  setContext(playlist.track_ids, true); const first = state.tracks.find(track => track.id === state.preferences.context[0]); if (first) playTrack(first);
});
$('playlist-delete').addEventListener('click', () => {
  const playlist = state.playlists.find(item => item.id === state.selectedPlaylist); if (!playlist) return;
  const content = openActions('Удалить плейлист?');
  content.append(textElement('p', 'secondary', `«${playlist.name}» будет удалён. Песни останутся в библиотеке.`));
  content.append(actionButton('Удалить плейлист', async () => {
    await request(`/api/playlists/${encodeURIComponent(playlist.id)}/delete`, {});
    state.playlists = state.playlists.filter(item => item.id !== playlist.id); state.selectedPlaylist = null;
    $('action-dialog').close(); renderPlaylists();
  }));
  content.append(actionButton('Отмена', () => $('action-dialog').close()));
});
$('shuffle').addEventListener('click', () => { state.preferences.shuffle = !state.preferences.shuffle; if (state.preferences.shuffle) setContext(shuffledQueue(state.preferences.context, state.preferences.contextTrack), false, state.preferences.contextTrack); savePreferences(); renderPreferences(); });
$('repeat').addEventListener('click', () => { const modes = ['off', 'all', 'one']; state.preferences.repeat = modes[(modes.indexOf(state.preferences.repeat) + 1) % 3]; savePreferences(); renderPreferences(); });
$('show-queue').addEventListener('click', openQueue);
$('library-queue').addEventListener('click', openQueue);
$('library-refresh').addEventListener('click', async () => { const button = $('library-refresh'); button.disabled = true; try { await refreshLibrary(); notice('Библиотека обновлена'); } catch (error) { notice(error.message); } finally { button.disabled = false; } });
$('current-actions').addEventListener('click', () => { if (state.current) openTrackActions(state.current); });
$('close-action').addEventListener('click', () => $('action-dialog').close());
$('discover-form').addEventListener('submit', searchMusic);
$('discover-query').addEventListener('input', () => {
  try { $('discover-submit').textContent = discoveryTarget($('discover-query').value).kind === 'link' ? 'Добавить по ссылке' : 'Найти'; }
  catch { $('discover-submit').textContent = 'Проверить ссылку'; }
});
$('close-notice').addEventListener('click', () => { $('notice').hidden = true; });
let searchFrame;
$('search').addEventListener('input', () => { cancelAnimationFrame(searchFrame); searchFrame = requestAnimationFrame(renderLibrary); });
$('artist-filter').addEventListener('change', renderLibrary);
$('empty-action').addEventListener('click', () => {
  if (state.tracks.length) { $('search').value = ''; $('artist-filter').value = ''; state.onlyFavorites = false; $('favorites-filter').setAttribute('aria-pressed', 'false'); renderLibrary(); }
  else switchTab('discover');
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
  telegram.enableVerticalSwipes?.();
  if (telegram.isVersionAtLeast?.('8.0') && telegram.requestFullscreen) { try { telegram.requestFullscreen(); } catch {} }
  try { telegram.setHeaderColor('#101714'); telegram.setBackgroundColor('#101714'); telegram.setBottomBarColor?.('#19231d'); } catch {}
  telegram.onEvent('contentSafeAreaChanged', updateTelegramInsets);
  telegram.onEvent('safeAreaChanged', updateTelegramInsets);
  telegram.onEvent('fullscreenChanged', updateTelegramInsets);
  telegram.onEvent('viewportChanged', measurePlayer);
  updateTelegramInsets();
}
initialize();
