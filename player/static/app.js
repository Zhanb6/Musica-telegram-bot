import { pageScrollPosition, scrollPageTo } from './modal_scroll.mjs';
import { bindBackGesture } from './navigation.mjs';
import { bindSheetGestures, openSheet, closeSheet } from './sheet_gestures.mjs';
import { youtubeCover, collectionCovers } from './artwork.mjs';
import { PlaybackReporter, SerialTransport } from './telemetry.mjs';
import { previewPlayback } from './preview.mjs';
import { keyboardViewport, keyboardEditorFrame } from './viewport.mjs';
import { libraryTracks, groupArtists, ownedArtistTopics } from './library.mjs';
import { discoveryTarget, discoveryIdentity, localSearchTracks, readSearchRecents, rememberSearch } from './discovery.mjs';
import { validatePreferences, nextPlayback, consumeQueuedRequest, queueRequestIsCurrent, shuffledQueue, upcomingPlayback } from './preferences.mjs';

const $ = id => document.getElementById(id);
const telegram = window.Telegram?.WebApp;
const BOT_LAUNCH_URL = 'https://t.me/Musica_Downloadbot?start=player';
const state = {
  csrf: null, sessionGeneration: 0, tracks: [], filtered: [], collectionTracks: [], tab: 'artists', period: '7d',
  current: null, currentFromQueue: false, audio: null, reporter: null, detachAudio: null, generation: 0,
  seeking: false, seekTarget: null, statsRequest: 0,
  userId: null, preferences: { queue: [], context: [], contextTrack: null, shuffle: false, repeat: 'off', sort: 'recent' },
  selectedArtist: null, artistListScrollY: 0, playlistListScrollY: 0, artistTopics: new Map(), preview: null, previewContext: [], previewFollowsCurrent: false, actionView: null, queueRevision: 0, favorites: new Set(), onlyFavorites: false, onlyHidden: false, hiddenReturnFilters: null, visibilityJobs: new Map(), playlists: [], selectedPlaylist: null, searchRequest: 0, searchQuery: '', searchResults: [], searchRecents: [], searchFlight: null, musicIntent: 0, addJobs: new Map(),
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

function decorateTrackArt(element, track, large = false) {
  const key = JSON.stringify([track.id, track.artist, large]);
  if (element.dataset.artKey === key) return;
  decorateArt(element, track.artist);
  element.dataset.artKey = key;
  const url = youtubeCover(track.id, large);
  if (!url) return;
  const image = document.createElement('img');
  image.className = 'art-image'; image.alt = ''; image.setAttribute('aria-hidden', 'true');
  image.loading = large ? 'eager' : 'lazy'; image.decoding = 'async'; image.referrerPolicy = 'no-referrer';
  image.addEventListener('error', () => image.remove(), { once: true });
  image.src = url; element.append(image);
}

function notice(message) {
  $('notice-text').textContent = message;
  $('notice').hidden = false;
}

function authFailed(message, title = 'Открой плеер через бота') {
  state.sessionGeneration++;
  state.audio?.pause();
  state.csrf = null;
  closeSheet($('track-details'), { immediate: true }); closeSheet($('action-dialog'), { immediate: true });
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
  const owner = state.userId, generation = state.sessionGeneration, csrf = state.csrf;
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
    if (response.status === 401 && path !== '/api/auth' && owner === state.userId && generation === state.sessionGeneration && csrf === state.csrf) {
      authFailed('Сессия закончилась. Открой «🎧 Мой плеер» в боте заново.');
    }
    throw error;
  }
  return body;
}

const transport = new SerialTransport(request);

function noteMusicSelection() { return ++state.musicIntent; }

function trackRow(track, queue = state.filtered, playlistId = null, preserveOrder = false) {
  const row = document.createElement('article');
  row.className = `track-row${track.id === state.current?.id ? ' current' : ''}`;
  row.dataset.trackId = track.id;
  const play = document.createElement('button');
  play.type = 'button'; play.className = 'track-action track-main';
  const playing = track.id === state.current?.id && state.audio && !state.audio.paused && !state.audio.ended;
  play.setAttribute('aria-label', `${playing ? 'Играет' : 'Играть'}: ${track.title} — ${track.performer || track.artist}`);
  play.setAttribute('aria-pressed', String(Boolean(playing)));
  play.disabled = track.supported === false;
  const art = textElement('span', 'track-art', '');
  art.setAttribute('aria-hidden', 'true'); decorateTrackArt(art, track);
  const copy = textElement('span', 'track-copy', '');
  copy.append(textElement('span', 'track-title track-preview-title', track.title));
  copy.append(textElement('span', 'track-performer', track.performer || track.artist));
  if (track.supported === false) copy.append(textElement('span', 'unavailable-label', track.reason || 'Аудио пока недоступно'));
  play.append(art, copy);
  let pointer = null;
  play.addEventListener('pointerdown', event => {
    pointer = { id: event.pointerId, x: event.clientX, y: event.clientY, moved: false };
  });
  play.addEventListener('pointermove', event => {
    if (pointer?.id === event.pointerId && Math.hypot(event.clientX - pointer.x, event.clientY - pointer.y) > 10) pointer.moved = true;
  });
  play.addEventListener('pointercancel', () => { if (pointer) pointer.moved = true; });
  play.addEventListener('click', event => {
    const moved = pointer?.moved; pointer = null;
    const selection = window.getSelection?.();
    if ((event.detail !== 0 && moved) || (selection?.toString() && play.contains(selection.anchorNode))) return;
    noteMusicSelection();
    if (state.current?.id === track.id) { if (state.audio?.paused) togglePlay(); }
    else { setContext(queue.map(item => item.id), !preserveOrder, track.id); playTrack(track); }
  });
  const more = document.createElement('button');
  more.type = 'button'; more.className = 'icon-button row-more';
  more.setAttribute('aria-label', `Действия: ${track.title}`);
  more.setAttribute('aria-haspopup', 'dialog');
  more.append(icon('more'));
  more.addEventListener('click', () => openTrackActions(track, playlistId, queue));
  row.append(play, more);
  return row;
}

function renderLibrary() {
  const search = $('search').value.trim().toLocaleLowerCase('ru');
  const artist = $('artist-filter').value;
  state.filtered = state.tracks.filter(track => (
    (state.onlyHidden ? track.hidden === true : track.hidden !== true)
    && (!artist || track.artist === artist)
    && (!state.onlyFavorites || state.favorites.has(track.id))
    && (!search || `${track.title} ${track.artist} ${track.performer || ''}`.toLocaleLowerCase('ru').includes(search))
  ));
  if (state.preferences.sort === 'recent') {
    state.filtered.sort((a, b) => (Date.parse(b.added_at) || 0) - (Date.parse(a.added_at) || 0));
  } else {
    const key = state.preferences.sort;
    state.filtered.sort((a, b) => a[key].localeCompare(b[key], 'ru') || a.title.localeCompare(b.title, 'ru'));
  }
  const artistTracks = state.filtered.filter(track => state.artistTopics.has(track.artist));
  const groups = groupArtists(artistTracks, state.preferences.sort);
  const artistTab = state.tab === 'artists';
  const showingArtists = artistTab && state.selectedArtist === null;
  const visibleTracks = artistTab && state.selectedArtist !== null
    ? artistTracks.filter(track => track.artist === state.selectedArtist) : state.filtered;
  const fragment = document.createDocumentFragment();
  if (!showingArtists) for (const track of visibleTracks) fragment.append(trackRow(track, visibleTracks));
  $('track-list').replaceChildren(fragment);
  $('track-list').hidden = showingArtists;
  const cards = document.createDocumentFragment();
  if (showingArtists) for (const group of groups) {
    const card = document.createElement('button');
    card.className = 'artist-card';
    const art = textElement('span', 'track-art', ''); art.setAttribute('aria-hidden', 'true'); decorateTrackArt(art, group.tracks[0]);
    const copy = textElement('span', 'artist-card-copy', '');
    copy.append(textElement('strong', 'artist-card-name', group.name), textElement('span', 'artist-card-count', `${group.tracks.length} ${plural(group.tracks.length, ['песня', 'песни', 'песен'])}`));
    if (state.artistTopics.has(group.name)) copy.append(textElement('span', 'artist-topic-badge', 'Тема в Telegram'));
    card.append(art, copy, icon('arrow'));
    card.setAttribute('aria-label', `Открыть артиста: ${group.name}, ${group.tracks.length} ${plural(group.tracks.length, ['песня', 'песни', 'песен'])}`);
    card.addEventListener('click', () => { state.artistListScrollY = pageScrollPosition().y; state.selectedArtist = group.id; renderLibrary(); $('artist-detail').scrollIntoView({ block: 'start', behavior: 'instant' }); });
    cards.append(card);
  }
  $('artist-browser').replaceChildren(cards);
  $('artist-browser').hidden = !showingArtists;
  $('artist-detail').hidden = !artistTab || state.selectedArtist === null;
  syncBackButton();
  state.collectionTracks = artistTab ? (state.selectedArtist !== null ? visibleTracks : artistTracks) : visibleTracks;
  renderCollectionHeader(showingArtists);
  const threadId = state.artistTopics.get(state.selectedArtist);
  $('open-artist-topic').hidden = !threadId;
  if (threadId) $('open-artist-topic').href = `https://t.me/Musica_Downloadbot/${threadId}`;
  $('artist-detail-title').textContent = state.selectedArtist || '';
  $('artist-detail-count').textContent = `${visibleTracks.length} ${plural(visibleTracks.length, ['песня', 'песни', 'песен'])} с учётом фильтров`;
  $('visible-count').textContent = showingArtists
    ? `${groups.length} ${plural(groups.length, ['артист', 'артиста', 'артистов'])}`
    : `${visibleTracks.length} ${plural(visibleTracks.length, ['песня', 'песни', 'песен'])}`;
  $('library-empty').hidden = (showingArtists ? groups.length : visibleTracks.length) > 0;
  const filtered = state.tracks.length > 0;
  $('empty-title').textContent = state.onlyFavorites && !search && !artist ? 'Сохрани любимые песни' : filtered ? 'Ничего не нашлось' : 'Пока нет музыки';
  $('empty-message').textContent = state.onlyFavorites ? 'Переключись на «Песни», открой ··· и добавь любимые треки в избранное.' : filtered ? 'Измени поиск или сбрось фильтры, чтобы увидеть больше музыки.' : 'Найди и добавь первую песню во вкладке «Поиск».';
  const hiddenEmpty = state.onlyHidden && !state.tracks.some(track => track.hidden);
  $('empty-action').hidden = Boolean(hiddenEmpty);
  if (hiddenEmpty) { $('empty-title').textContent = 'Нет скрытых песен'; $('empty-message').textContent = 'Скрой песню через меню ···. Здесь её можно будет вернуть.'; }
  const noTopics = artistTab && !state.artistTopics.size;
  if (noTopics) { $('empty-title').textContent = 'Пока нет тем артистов'; $('empty-message').textContent = 'Здесь будут артисты с темой в твоём Telegram. Все сохранённые песни доступны в разделе «Песни».'; }
  $('empty-action').replaceChildren(document.createTextNode(noTopics ? 'Открыть все песни ' : filtered ? 'Сбросить фильтры ' : 'Найти музыку '), icon('arrow'));

}

function renderCollectionHeader(showingArtists) {
  const favorite = state.onlyFavorites;
  const artist = state.tab === 'artists';
  $('collection-hero').classList.toggle('favorites-collection', favorite);
  $('hidden-filter').textContent = `Скрытые (${state.tracks.filter(track => track.hidden).length})`;
  $('hidden-filter').setAttribute('aria-pressed', String(state.onlyHidden));
  const title = state.onlyHidden ? 'Скрытые песни' : artist && state.selectedArtist ? state.selectedArtist : showingArtists ? favorite ? 'Любимые артисты' : 'Артисты' : favorite ? 'Любимые треки' : 'Моя музыка';
  $('library-title').textContent = title;
  $('collection-kicker').textContent = state.onlyHidden ? 'ТВОЯ КОЛЛЕКЦИЯ' : favorite ? 'ИЗБРАННОЕ' : artist ? 'ТВОИ ТЕМЫ В TELEGRAM' : 'ТВОЯ КОЛЛЕКЦИЯ';
  renderCollectionArt(favorite, artist);
  $('library-description').textContent = state.onlyHidden ? 'Их можно слушать или вернуть в библиотеку.' : favorite ? 'Музыка, к которой хочется возвращаться.' : artist ? state.selectedArtist ? 'Песни из твоей темы в Telegram.' : 'Выбери артиста и найди своё звучание.' : 'Все сохранённые песни. Всегда рядом.';
  const count = state.collectionTracks.length;
  $('library-count').textContent = `${count} ${plural(count, ['песня', 'песни', 'песен'])}`;
  renderCollectionPlayback();
}

function renderCollectionArt(favorite, artist) {
  const element = $('collection-art');
  const selected = artist && state.selectedArtist !== null;
  const mode = favorite ? 'favorite' : selected ? 'artist' : artist ? 'overview' : 'collage';
  const tracks = mode === 'artist'
    ? collectionCovers(state.tracks.filter(track => !track.hidden), state.selectedArtist).slice(0, 1)
    : mode === 'collage' ? collectionCovers(state.collectionTracks) : [];
  const key = JSON.stringify([mode, selected ? state.selectedArtist : null, tracks.map(track => [track.id, track.artist])]);
  if (element.dataset.collectionKey === key) return;
  element.dataset.collectionKey = key;
  element.classList.toggle('cover-collage', mode === 'collage');
  element.classList.toggle('single-cover', tracks.length === 1);
  element.classList.toggle('artist-cover', mode === 'artist');
  if (mode === 'favorite' || mode === 'overview') { element.replaceChildren(icon(mode === 'favorite' ? 'heart' : 'artists')); return; }
  const tiles = document.createDocumentFragment();
  const count = mode === 'artist' || tracks.length === 1 ? 1 : 4;
  for (let index = 0; index < count; index++) {
    const tile = textElement('span', 'track-art collection-tile', ''); tile.setAttribute('aria-hidden', 'true');
    if (tracks[index]) decorateTrackArt(tile, tracks[index]);
    else { decorateArt(tile, mode === 'artist' ? state.selectedArtist : `Musica ${index}`); if (mode === 'collage') tile.textContent = 'm.'; }
    tiles.append(tile);
  }
  element.replaceChildren(tiles);
}

function collectionIsCurrent() {
  const ids = state.collectionTracks.filter(track => track.supported !== false).map(track => track.id);
  return Boolean(state.current && ids.includes(state.current.id) && ids.length === state.preferences.context.length && ids.every(id => state.preferences.context.includes(id)));
}

function renderCollectionPlayback() {
  const playing = collectionIsCurrent() && state.audio && !state.audio.paused && !state.audio.ended;
  $('collection-play').replaceChildren(icon(playing ? 'pause' : 'play'), textElement('span', '', playing ? 'Пауза' : 'Играть'));
  $('collection-play').setAttribute('aria-label', `${playing ? 'Пауза' : 'Играть'}: ${$('library-title').textContent}`);
  $('collection-play').disabled = !state.collectionTracks.some(track => track.supported !== false);
}

function playCollection() {
  noteMusicSelection();
  if (collectionIsCurrent() && state.audio) { togglePlay(); return; }
  const ids = state.collectionTracks.filter(track => track.supported !== false).map(track => track.id);
  if (!ids.length) return;
  setContext(ids, true);
  const first = state.tracks.find(track => track.id === state.preferences.context[0]);
  if (first) playTrack(first);
}

function renderPlaybackState() {
  const audio = state.audio;
  const playing = audio && !audio.paused && !audio.ended;
  $('toggle-play').replaceChildren(icon(playing ? 'pause' : 'play'));
  $('toggle-play').setAttribute('aria-label', playing ? 'Пауза' : 'Воспроизвести');
  for (const row of document.querySelectorAll('#track-list .track-row, #playlist-tracks .track-row, #action-content .track-row, #discover-results .track-row')) {
    const current = row.dataset.trackId === state.current?.id;
    row.classList.toggle('current', current);
    const button = row.querySelector('.track-action');
    if (button && !button.disabled) {
      const track = state.tracks.find(item => item.id === row.dataset.trackId);
      if (!track) continue;
      button.setAttribute('aria-pressed', String(Boolean(current && playing)));
      button.setAttribute('aria-label', `${current && playing ? 'Играет' : 'Играть'}: ${track.title} — ${track.performer || track.artist}`);
      const label = row.querySelector('.discovery-play-label'); if (label) label.textContent = current && playing ? 'Играет' : 'Играть';
    }
  }
  updateTrackDetails();
  renderCollectionPlayback();
}

function renderProgress() {
  const audio = state.audio;
  if (!audio) return;
  const duration = Number.isFinite(audio.duration) ? audio.duration : state.current?.duration_seconds || 0;
  const position = Math.max(0, Number(state.seeking && state.seekTarget !== null ? state.seekTarget : audio.currentTime) || 0);
  $('elapsed').textContent = clock(position);
  $('duration').textContent = duration > 0 ? clock(duration) : '—:—';
  $('mini-time').textContent = `${clock(position)} / ${duration > 0 ? clock(duration) : '—:—'}`;
  $('mini-progress-fill').style.width = `${duration > 0 ? Math.min(100, Math.max(0, position / duration * 100)) : 0}%`;
  $('seek').disabled = !(duration > 0);
  $('seek').max = String(duration || 100);
  if (!state.seeking) $('seek').value = String(audio.currentTime || 0);
  $('seek').setAttribute('aria-valuetext', `${clock(audio.currentTime)} из ${clock(duration)}`);
  renderFullProgress();
}

function measurePlayer() {
  const height = $('now-playing').hidden ? 0 : $('now-playing').getBoundingClientRect().height;
  const navigationHeight = $('bottom-nav').getBoundingClientRect().height;
  document.documentElement.style.setProperty('--nav-height', `${navigationHeight}px`);
  document.documentElement.style.setProperty('--player-height', `${height + navigationHeight}px`);
}

function setPlayerStatus(text, loading = false) {
  $('player-status').textContent = text;
  $('toggle-play').classList.toggle('loading', loading);
  renderFullProgress();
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

function playTrack(track, fromQueue = false, onBlocked = null) {
  if (!state.csrf || track.supported === false) return;
  retireAudio();
  const generation = ++state.generation;
  state.current = track;
  if (state.previewFollowsCurrent) state.preview = track;
  state.currentFromQueue = fromQueue;
  if (!fromQueue) state.preferences.contextTrack = track.id;
  savePreferences();
  refreshQueueView();
  state.seeking = false; state.seekTarget = null;
  const audio = document.createElement('audio');
  audio.preload = 'metadata';
  audio.setAttribute('playsinline', '');
  audio.setAttribute('x-webkit-airplay', 'allow');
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
    for (const job of state.addJobs.values()) if (job.trackId === track.id) job.blocked = false;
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
    renderPlaybackState(); renderProgress();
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
    state.seeking = false; state.seekTarget = null;
    if (!audio.paused && audio.readyState >= 3) reporter.playing(audio.currentTime);
    setPlayerStatus(audio.paused ? 'Пауза' : 'Играет');
    renderProgress();
  });
  listen('ended', () => {
    reporter.sample(audio.currentTime, audio.playbackRate);
    reporter.transition('ended', audio.currentTime);
    setPlayerStatus('Конец песни'); renderProgress();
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
  decorateTrackArt($('player-art'), track);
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
    if (error.name === 'NotAllowedError') onBlocked?.();
    else notice('Не удалось начать воспроизведение. Попробуй ещё раз.');
  });
}

function togglePlay() {
  noteMusicSelection();
  if (!state.audio || !state.current) return;
  if (state.audio.paused || state.audio.ended) {
    if (state.reporter?.disabled || state.audio.error) { playTrack(state.current, state.currentFromQueue); return; }
    state.audio.play().catch(() => notice('Нажми воспроизведение ещё раз.'));
  } else state.audio.pause();
}

function openFullPlayer(track, context = state.filtered) {
  state.preview = track;
  state.previewContext = context.map(item => item.id);
  state.previewFollowsCurrent = track.id === state.current?.id;
  $('output-status').hidden = true;
  updateTrackDetails();
  openSheet($('track-details'));
  telegram?.BackButton?.show();
  $('full-player-body').scrollTop = 0; $('detail-title').scrollTop = 0; $('detail-artist').scrollTop = 0;
  $('track-details').focus({ preventScroll: true });
}

function updateTrackDetails() {
  const track = state.preview;
  if (!track) return;
  const preview = previewPlayback(track, state.current, state.audio);
  const changed = $('detail-title').dataset.trackId !== track.id;
  $('detail-title').dataset.trackId = track.id;
  if ($('detail-title').textContent !== track.title) $('detail-title').textContent = track.title;
  if ($('detail-artist').textContent !== (track.performer || track.artist)) $('detail-artist').textContent = track.performer || track.artist;
  if (changed) { $('detail-title').scrollTop = 0; $('detail-artist').scrollTop = 0; }
  decorateTrackArt($('full-player-art'), track, true);
  $('track-details').style.setProperty('--player-hue', $('full-player-art').style.getPropertyValue('--art-hue'));
  $('detail-duration').textContent = preview.duration ? `Длительность · ${clock(preview.duration)}` : '';
  $('full-player-heading').textContent = preview.isCurrent ? 'СЕЙЧАС ИГРАЕТ' : 'ПРОСМОТР ПЕСНИ';
  $('full-play').replaceChildren(icon(preview.playing ? 'pause' : 'play'));
  $('full-play').disabled = track.supported === false;
  $('full-play').setAttribute('aria-label', `${preview.playing ? 'Пауза' : 'Играть'}: ${track.title}`);
  $('full-previous').disabled = !preview.isCurrent;
  $('full-next').disabled = !preview.isCurrent;
  $('output-device').disabled = !preview.isCurrent;
  const favorite = state.favorites.has(track.id);
  $('full-favorite').replaceChildren(icon('heart'));
  $('full-favorite').classList.toggle('favorite', favorite);
  $('full-favorite').setAttribute('aria-label', favorite ? 'Убрать из избранного' : 'Добавить в избранное');
  $('full-favorite').setAttribute('aria-pressed', String(favorite));
  renderFullProgress();
}

function renderFullProgress() {
  if (!state.preview) return;
  const preview = previewPlayback(state.preview, state.current, state.audio);
  $('full-elapsed').textContent = clock(preview.isCurrent && state.seeking && state.seekTarget !== null ? state.seekTarget : preview.position);
  $('full-duration').textContent = clock(preview.duration);
  $('full-seek').disabled = !preview.canSeek;
  $('full-seek').max = String(preview.duration || 100);
  if (!state.seeking || !preview.isCurrent) $('full-seek').value = String(preview.position);
  $('full-seek').setAttribute('aria-valuetext', `${clock(preview.position)} из ${clock(preview.duration)}`);
  const status = preview.isCurrent ? $('player-status').textContent : state.preview.supported === false ? state.preview.reason || 'Аудио недоступно' : 'Нажми ▶, чтобы начать';
  $('full-status').textContent = ['Играет', 'Пауза'].includes(status) ? '' : status;
}

function stepTrack(direction, automatic = false) {
  if (!automatic) noteMusicSelection();
  const preferences = validatePreferences(state.preferences, state.tracks);
  const next = nextPlayback(preferences, state.current?.id, { direction, automatic });
  state.preferences = next.preferences;
  savePreferences();
  const track = state.tracks.find(item => item.id === next.id);
  if (track) playTrack(track, next.fromQueue);
  else { refreshQueueView(); renderPlaybackState(); }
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
  $('refresh-stats').disabled = true;
  $('refresh-stats').textContent = 'Обновляем…';
  try {
    if (flush && state.audio) {
      state.reporter?.sample(state.audio.currentTime, state.audio.playbackRate);
      state.reporter?.progress();
      await transport.idle();
    }
    const stats = await request(`/api/stats?period=${encodeURIComponent(period)}`);
    if (requestId !== state.statsRequest) return;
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
    if (requestId === state.statsRequest) { $('stats-loading').hidden = true; $('refresh-stats').disabled = false; $('refresh-stats').textContent = 'Обновить'; }
  }
}

function switchTab(tab, { root = false } = {}) {
  if (root) {
    if (state.onlyHidden) leaveHiddenLibrary();
    if (tab === 'artists') state.selectedArtist = null;
    if (tab === 'playlists') state.selectedPlaylist = null;
  }
  compactSearchRestore = null;
  state.tab = tab;
  scrollPageTo({ top: 0, behavior: 'instant' });
  $('library-view').hidden = !['library', 'artists'].includes(tab);
  for (const name of ['discover', 'playlists', 'stats']) $(`${name}-view`).hidden = tab !== name;
  document.querySelectorAll('[data-tab]').forEach(button => {
    button.classList.toggle('active', button.dataset.tab === tab);
    if (button.dataset.tab === tab) button.setAttribute('aria-current', 'page');
    else button.removeAttribute('aria-current');
  });
  if (tab === 'stats') loadStats();
  if (tab === 'playlists') renderPlaylists();
  if (tab === 'library' || tab === 'artists') renderLibrary();
  syncBackButton();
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

let keyboardState = null;
let keyboardWasOpen = false;
let previousVisibleHeight = 0;
let previousEditor = null;
let compactSearchEditor = null;
let compactSearchRestore = null;

function updateKeyboardLayout() {
  const viewport = window.visualViewport;
  const editing = document.activeElement?.matches('input:not([type="range"]):not([type="button"]):not([type="submit"]),textarea,select');
  const browserHeight = viewport?.height || window.innerHeight;
  const telegramHeight = Number(telegram?.viewportHeight) || browserHeight;
  const height = Math.min(browserHeight, telegramHeight);
  const top = viewport?.offsetTop || 0;
  keyboardState = keyboardViewport(keyboardState, {
    width: window.innerWidth, layoutHeight: window.innerHeight, height,
    editing: Boolean(editing), scale: viewport?.scale || 1,
    canHaveKeyboard: navigator.maxTouchPoints > 0 || ['ios', 'android'].includes(telegram?.platform),
  });
  const keyboardOpen = keyboardState.keyboardOpen;
  const editor = document.activeElement;
  const frame = keyboardEditorFrame({ height, top, keyboardOpen });
  document.documentElement.style.setProperty('--keyboard-editor-top', `${frame.top}px`);
  document.documentElement.style.setProperty('--keyboard-editor-height', `${frame.maxHeight}px`);
  const compactSearch = frame.compact && editor?.closest('.search-field') ? editor : null;
  if (compactSearchEditor && compactSearchEditor !== compactSearch) compactSearchEditor.classList.remove('compact-search-input');
  if (compactSearch && !compactSearchRestore) compactSearchRestore = { x: pageScrollPosition().x, y: pageScrollPosition().y, tab: state.tab, artist: state.selectedArtist };
  compactSearchEditor = compactSearch;
  compactSearch?.classList.add('compact-search-input');
  $('action-dialog').classList.toggle('compact-editor', Boolean(frame.compact && editor?.closest('.name-form')));
  if (!keyboardOpen && compactSearchRestore) {
    const restore = compactSearchRestore; compactSearchRestore = null;
    requestAnimationFrame(() => { if (state.tab === restore.tab && state.selectedArtist === restore.artist) scrollPageTo({ left: restore.x, top: restore.y, behavior: 'instant' }); });
  }
  document.documentElement.style.setProperty('--visible-viewport-height', `${height}px`);
  document.documentElement.style.setProperty('--visible-viewport-top', `${top}px`);
  document.body.classList.toggle('keyboard-open', keyboardOpen);
  measurePlayer();
  const needsFit = keyboardOpen && (!keyboardWasOpen || Math.abs(previousVisibleHeight - height) > 2 || previousEditor !== editor);
  keyboardWasOpen = keyboardOpen;
  previousVisibleHeight = height;
  previousEditor = editor;
  // Adjust only after keyboard resize/focus, never on its scroll events. Native
  // viewport panning must not create a feedback loop or replace the input node.
  if (needsFit && !compactSearch && !editor.closest('dialog')) requestAnimationFrame(() => {
    if (document.activeElement !== editor || !document.body.classList.contains('keyboard-open')) return;
    const rect = editor.getBoundingClientRect();
    const delta = rect.bottom > top + height - 16 ? rect.bottom - (top + height - 16) : rect.top < top + 16 ? rect.top - (top + 16) : 0;
    if (Math.abs(delta) > 1) scrollPageTo({ top: pageScrollPosition().y + delta, behavior: 'instant' });
  });
}

async function initialize() {
  const authentication = ++state.sessionGeneration;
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
    if (authentication !== state.sessionGeneration) return;
    for (const [id, job] of state.addJobs) if (job.generation !== authentication) state.addJobs.delete(id);
    for (const [id, job] of state.visibilityJobs) if (job.generation !== authentication) state.visibilityJobs.delete(id);
    state.csrf = auth.csrf;
    if (state.userId !== null && state.userId !== String(auth.user.id)) {
      state.addJobs.clear(); state.visibilityJobs.clear(); state.onlyHidden = false; state.hiddenReturnFilters = null; noteMusicSelection(); state.searchResults = []; state.searchQuery = ''; state.searchRequest++; $('discover-query').value = '';
      state.detachAudio?.(); state.audio?.pause(); state.audio?.remove(); state.audio = null; state.reporter = null; state.current = null; state.preview = null; state.previewFollowsCurrent = false;
    }
    state.userId = String(auth.user.id);
    state.searchRecents = readSearchRecents(searchStorage(), state.userId); renderSearchRecents(); renderDiscover();
    if (!await refreshLibrary() || authentication !== state.sessionGeneration) return;
    restorePreferences();
    const [favorites, playlists] = await Promise.all([request('/api/favorites'), request('/api/playlists')]);
    if (authentication !== state.sessionGeneration || state.userId !== String(auth.user.id)) return;
    state.favorites = new Set(favorites.track_ids);
    state.playlists = playlists.playlists;
    $('sort-order').value = state.preferences.sort;
    renderPreferences();
    $('gate').hidden = true;
    $('app').hidden = false;
    renderLibrary();
  } catch (error) {
    if (authentication !== state.sessionGeneration) return;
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
  refreshQueueView();
}

function setContext(ids, applyShuffle = false, current = null) {
  if (applyShuffle && state.preferences.shuffle) ids = shuffledQueue(ids, current);
  state.preferences = validatePreferences({ ...state.preferences, context: ids, contextTrack: current }, state.tracks);
  savePreferences();
  refreshQueueView();
}

function setManualQueue(ids) {
  state.preferences = validatePreferences({ ...state.preferences, queue: ids }, state.tracks);
  savePreferences();
  refreshQueueView();
}

function renderPreferences() {
  $('shuffle').setAttribute('aria-pressed', String(state.preferences.shuffle));
  $('collection-shuffle').setAttribute('aria-pressed', String(state.preferences.shuffle));
  const repeat = state.preferences.repeat;
  $('repeat').replaceChildren(icon('repeat'));
  if (repeat === 'one') $('repeat').append(textElement('span', 'repeat-one', '1'));
  $('repeat').setAttribute('aria-pressed', String(repeat !== 'off'));
  $('repeat').setAttribute('aria-label', `Повтор: ${{off: 'выключен', all: 'все песни', one: 'одна песня'}[repeat]}. Нажми, чтобы изменить режим`);
}

async function refreshLibrary() {
  const owner = state.userId, generation = state.sessionGeneration, csrf = state.csrf;
  const library = await request('/api/library');
  if (!csrf || csrf !== state.csrf || owner !== state.userId || generation !== state.sessionGeneration) return false;
  if (String(library.user?.id) !== owner) { authFailed('Сессия изменилась. Открой плеер через бота заново.'); return false; }
  state.tracks = libraryTracks(library.tracks || []);
  state.artistTopics = ownedArtistTopics(state.tracks, library.artist_topics);
  if (state.tracks.some(track => typeof track.favorite === 'boolean')) state.favorites = new Set(state.tracks.filter(track => track.favorite).map(track => track.id));
  const artistValue = $('artist-filter').value;
  const artists = [...state.artistTopics.keys()].filter(artist => state.tracks.some(track => track.artist === artist && !track.hidden)).sort((a, b) => a.localeCompare(b, 'ru'));
  $('artist-filter').replaceChildren(new Option('Все песни', ''), ...artists.map(artist => new Option(artist, artist)));
  if (artists.includes(artistValue)) $('artist-filter').value = artistValue;
  $('library-count').textContent = String(state.tracks.length);
  $('library-description').textContent = `${state.tracks.length} ${plural(state.tracks.length, ['песня', 'песни', 'песен'])} · ${artists.length} ${plural(artists.length, ['исполнитель', 'исполнителя', 'исполнителей'])} · из твоей библиотеки Telegram`;
  state.preferences = validatePreferences(state.preferences, state.tracks);
  refreshQueueView();
  renderLibrary();
  renderPlaylists();
  return true;
}

function actionButton(label, operation, className = 'menu-action') {
  const button = textElement('button', className, label);
  button.type = 'button';
  button.addEventListener('click', async () => {
    button.disabled = true;
    const label = button.textContent; button.textContent = 'Подожди…';
    try { await operation(); }
    catch (error) { actionError(error.message); }
    finally { button.disabled = false; button.textContent = label; }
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
  error.title = message;
}

function openActions(title) {
  state.actionView = null; state.queueRevision++;
  $('action-title').textContent = title; $('action-title').hidden = false;
  $('action-song').hidden = true; $('action-song').replaceChildren();
  $('action-content').replaceChildren();
  openSheet($('action-dialog'));
  telegram?.BackButton?.show();
  $('action-dialog').focus({ preventScroll: true });
  $('action-body').scrollTop = 0;
  return $('action-content');
}

function openTrackActions(track, playlistId = null, queue = state.filtered) {
  const content = openActions(track.title);
  state.actionView = 'track'; state.actionTrack = { id: track.id, playlistId, queue };
  const header = $('action-song');
  const art = textElement('span', 'track-art', ''); art.setAttribute('aria-hidden', 'true'); decorateTrackArt(art, track);
  const copy = textElement('span', 'action-song-copy', '');
  copy.append(textElement('strong', '', track.title), textElement('span', 'secondary', track.performer || track.artist));
  header.append(art, copy); header.hidden = false; $('action-title').hidden = true;
  content.append(actionButton(state.favorites.has(track.id) ? '♥ Убрать из избранного' : '♡ Добавить в избранное', async () => {
    const result = await request('/api/favorites', { track_id: track.id, favorite: !state.favorites.has(track.id) });
    state.favorites = new Set(result.track_ids);
    renderLibrary(); renderPlaylists(); updateTrackDetails(); openTrackActions(track, playlistId, queue);
  }));
  const owned = state.tracks?.find(item => item.id === track.id) || track;
  const visibility = state.visibilityJobs?.get(track.id);
  const visibilityButton = actionButton(visibility?.pending ? 'Сохраняем…' : owned.hidden ? 'Вернуть в библиотеку' : 'Скрыть песню', () => setTrackVisibility(owned, !owned.hidden));
  visibilityButton.disabled = Boolean(visibility?.pending);
  content.append(visibilityButton);
  if (visibility?.error) content.append(textElement('p', 'action-error', visibility.error));
  if (track.supported !== false) content.append(actionButton('＋ Добавить в очередь', () => {
    noteMusicSelection();
    setManualQueue([...state.preferences.queue, track.id]);
    openQueue();
  }));
  content.append(actionButton('Открыть плеер', () => { closeSheet($('action-dialog'), { immediate: true }); openFullPlayer(track, queue); }));
  content.append(actionButton('＋ Добавить в плейлист', () => choosePlaylist(track)));
  if (playlistId) content.append(actionButton('Убрать из этого плейлиста', async () => {
    const playlist = state.playlists.find(item => item.id === playlistId);
    if (!playlist) return;
    await updatePlaylist(playlist, { track_ids: playlist.track_ids.filter(id => id !== track.id) });
    closeSheet($('action-dialog')); renderPlaylists();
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
  input.autocomplete = 'off'; input.placeholder = 'Название плейлиста'; label.append(input);
  const submit = textElement('button', 'primary-button', 'Сохранить'); submit.type = 'submit';
  form.append(label, submit); content.append(form);
  form.addEventListener('submit', async event => {
    event.preventDefault(); const name = input.value.trim(); if (!name) { input.focus(); return; }
    $('action-error')?.remove();
    submit.disabled = true; submit.textContent = 'Сохраняем…';
    try {
      let result;
      if (playlist) result = await updatePlaylist(playlist, { name });
      else {
        result = (await request('/api/playlists', { name })).playlist;
        state.playlists.push(result);
      }
      state.selectedPlaylist = result.id;
      if (track) await updatePlaylist(result, { track_ids: [...result.track_ids, track.id] });
      closeSheet($('action-dialog')); switchTab('playlists');
    } catch (error) { actionError(error.message); }
    finally { submit.disabled = false; submit.textContent = 'Сохранить'; }
  });
  // Let the user focus the field; opening a dialog must not summon or move the keyboard.
}

function renderPlaylists() {
  const fragment = document.createDocumentFragment();
  if (!state.playlists.length) fragment.append(textElement('p', 'section-description', 'Пока нет плейлистов. Создай подборку для дороги, отдыха или тренировок.'));
  for (const playlist of state.playlists) {
    const button = document.createElement('button'); button.className = 'playlist-card';
    button.classList.toggle('selected', playlist.id === state.selectedPlaylist);
    button.setAttribute('aria-pressed', String(playlist.id === state.selectedPlaylist));
    button.append(icon('list'), textElement('strong', '', playlist.name), textElement('span', 'secondary', `${playlist.track_ids.length} ${plural(playlist.track_ids.length, ['песня', 'песни', 'песен'])}`));
    button.addEventListener('click', () => { state.playlistListScrollY = pageScrollPosition().y; state.selectedPlaylist = playlist.id; renderPlaylists(); $('playlist-content').scrollIntoView({ block: 'start', behavior: 'instant' }); });
    fragment.append(button);
  }
  $('playlist-list').replaceChildren(fragment);
  const playlist = state.playlists.find(item => item.id === state.selectedPlaylist);
  if (!playlist) state.selectedPlaylist = null;
  $('playlist-content').hidden = !playlist;
  $('playlist-list').hidden = Boolean(playlist);
  syncBackButton();
  if (!playlist) return;
  $('playlist-title').textContent = playlist.name;
  const tracks = playlist.track_ids.map(id => state.tracks.find(track => track.id === id)).filter(Boolean);
  $('playlist-play').disabled = !tracks.some(track => track.supported !== false);
  $('playlist-tracks').replaceChildren(...tracks.map(track => trackRow(track, tracks, playlist.id)));
  if (!tracks.length) $('playlist-tracks').append(textElement('p', 'section-description', 'Добавляй песни через меню ··· в библиотеке.'));
}

function openQueue() {
  openActions('Очередь воспроизведения');
  state.actionView = 'queue';
  refreshQueueView();
}

function refreshQueueView() {
  state.queueRevision++;
  if (state.actionView === 'queue' && $('action-dialog').open) renderQueue();
}

function queueAction(label, index, track, action, operation, className = 'menu-action') {
  const request = { revision: state.queueRevision, index, id: track.id };
  const button = actionButton(label, () => {
    // Old pointer/callback events must never address a shifted pending index.
    if (state.actionView !== 'queue' || !$('action-dialog').open || $('action-dialog').classList.contains('sheet-closing') || !queueRequestIsCurrent(state.preferences, request, state.queueRevision)) return;
    return operation();
  }, className);
  button.dataset.queueId = track.id;
  button.dataset.queueAction = action;
  return button;
}

function renderQueue() {
  const content = document.createDocumentFragment();
  const previous = $('action-content');
  const active = document.activeElement;
  const hadFocus = previous.contains(active);
  const focus = active?.dataset?.queueAction ? { id: active.dataset.queueId, action: active.dataset.queueAction } : null;
  const oldMatches = focus ? [...previous.querySelectorAll('[data-queue-action]')].filter(button => button.dataset.queueId === focus.id && button.dataset.queueAction === focus.action).length : 0;
  const scrollTop = $('action-body').scrollTop;
  const songCopy = track => {
    const copy = textElement('span', 'queue-song-copy', '');
    copy.append(textElement('span', 'queue-song-title', track.title), textElement('span', 'queue-song-artist', track.performer || track.artist));
    return copy;
  };
  if (state.current) {
    content.append(textElement('p', 'eyebrow', 'Сейчас играет'));
    const current = textElement('div', 'queue-now', '');
    const art = textElement('span', 'track-art', ''); art.setAttribute('aria-hidden', 'true'); decorateTrackArt(art, state.current);
    current.append(art, songCopy(state.current)); content.append(current);
  }
  content.append(textElement('p', 'eyebrow queue-next-label', 'Далее'));
  if (state.preferences.repeat !== 'off') content.append(textElement('p', 'queue-repeat', state.preferences.repeat === 'one' ? 'Повтор песни' : 'Повтор подборки'));
  const upcoming = upcomingPlayback(state.preferences, state.current?.id).filter(item => state.tracks.some(track => track.id === item.id));
  if (!upcoming.length) content.append(textElement('p', 'section-description', 'Следующих песен пока нет. Добавь песню через ···.'));
  for (const item of upcoming) {
    const track = state.tracks.find(track => track.id === item.id);
    const entry = textElement('div', 'queue-entry queue-song', '');
    const play = item.index !== null ? queueAction('', item.index, track, 'play', () => {
      noteMusicSelection();
      const selected = consumeQueuedRequest(state.preferences, state.current?.id, item.index);
      state.preferences = selected.preferences; savePreferences(); playTrack(track, selected.fromQueue);
    }, 'queue-song-play') : actionButton('', () => {
      if (state.actionView !== 'queue' || !$('action-dialog').open || $('action-dialog').classList.contains('sheet-closing') || revision !== state.queueRevision) return;
      noteMusicSelection(); playTrack(track);
    }, 'queue-song-play');
    const revision = state.queueRevision;
    if (item.index === null) { play.dataset.queueId = track.id; play.dataset.queueAction = 'context-play'; }
    play.setAttribute('aria-label', `Играть: ${track.title} — ${track.performer || track.artist}`);
    const art = textElement('span', 'track-art', ''); art.setAttribute('aria-hidden', 'true'); decorateTrackArt(art, track);
    play.append(art, songCopy(track)); entry.append(play);
    if (item.index !== null) {
      entry.append(textElement('span', 'queue-added', 'Добавлено тобой'));
      const controls = textElement('div', 'queue-actions', '');
      for (const [label, delta] of [['↑ Выше', -1], ['↓ Ниже', 1]]) {
        const button = queueAction(label, item.index, track, delta < 0 ? 'up' : 'down', () => {
          const ids = [...state.preferences.queue];
          [ids[item.index], ids[item.index + delta]] = [ids[item.index + delta], ids[item.index]];
          setManualQueue(ids);
        }, 'chip');
        button.disabled = item.index + delta < 0 || item.index + delta >= state.preferences.queue.length;
        controls.append(button);
      }
      controls.append(queueAction('Убрать', item.index, track, 'remove', () => { setManualQueue(state.preferences.queue.filter((_, position) => position !== item.index)); }, 'chip'));
      entry.append(controls);
    }
    content.append(entry);
  }
  previous.replaceChildren(content);
  $('action-body').scrollTop = scrollTop;
  if (hadFocus) {
    const matches = focus ? [...previous.querySelectorAll('[data-queue-action]')].filter(button => button.dataset.queueId === focus.id && button.dataset.queueAction === focus.action) : [];
    // A unique surviving request can keep focus. Duplicate instances are not
    // guessed after consumption; the dialog remains focused without scrolling.
    (oldMatches === 1 && matches.length === 1 ? matches[0] : $('action-dialog')).focus({ preventScroll: true });
  }

}

async function setTrackVisibility(track, hidden, { play = false } = {}) {
  const intent = play ? noteMusicSelection() : null;
  const owner = state.userId, generation = state.sessionGeneration, csrf = state.csrf;
  const pending = state.visibilityJobs.get(track.id);
  if (pending?.pending && pending.owner === owner && pending.generation === generation) {
    if (play && pending.hidden === hidden) { pending.intent = intent; pending.play = true; }
    return;
  }
  const entry = { owner, generation, csrf, hidden, play, intent, pending: true };
  state.visibilityJobs.set(track.id, entry);
  const current = () => state.userId === owner && state.sessionGeneration === generation && state.csrf === csrf && state.visibilityJobs.get(track.id) === entry;
  const render = () => {
    renderLibrary(); renderPlaylists(); renderDiscover();
    const action = state.actionTrack;
    if (state.actionView === 'track' && action?.id === track.id && $('action-dialog').open && !$('action-dialog').classList.contains('sheet-closing')) {
      const owned = state.tracks.find(item => item.id === track.id);
      if (owned) openTrackActions(owned, action.playlistId, action.queue);
    }
  };
  render();
  try {
    const result = await request('/api/library/visibility', { track_id: track.id, hidden });
    if (!current()) return;
    if (result.track_id !== track.id || result.hidden !== hidden) throw new Error('Не удалось сохранить изменение. Попробуй ещё раз.');
    state.tracks = state.tracks.map(item => item.id === track.id ? { ...item, hidden: result.hidden } : item);
    entry.pending = false;
    if (entry.play && state.musicIntent === entry.intent) {
      const ready = state.tracks.find(item => item.id === track.id);
      if (ready && ready.supported !== false) {
        setContext([ready.id], false, ready.id);
        if (state.current?.id === ready.id) { if (state.audio?.paused) togglePlay(); } else playTrack(ready);
      }
    }
  } catch (error) { if (current()) entry.error = error.message; }
  finally { entry.pending = false; if (current()) render(); }
}

function searchStorage() { try { return window.localStorage; } catch { return null; } }

function renderSearchRecents() {
  const fragment = document.createDocumentFragment();
  for (const query of state.searchRecents) {
    const button = textElement('button', 'chip recent-search', query);
    button.type = 'button';
    button.addEventListener('click', () => { $('discover-query').value = query; updateDiscoverInput(); searchMusic({ preventDefault() {} }); });
    fragment.append(button);
  }
  $('discover-recents').replaceChildren(fragment);
  $('discover-recents').hidden = !state.searchRecents.length;
}

function renderDiscover() {
  const content = document.createDocumentFragment();
  const query = state.searchQuery;
  const linkId = discoveryIdentity(query);
  const owned = linkId ? state.tracks.filter(track => track.id === linkId && !track.hidden) : localSearchTracks(state.tracks, query);
  const ownedIds = new Set(owned.map(track => track.id));
  const results = [...state.searchResults];
  if (linkId && !results.some(result => result.id === linkId)) results.push({ id: linkId, url: `https://www.youtube.com/watch?v=${linkId}`, title: 'Песня по ссылке YouTube', artist: '' });
  for (const result of results) {
    const job = state.addJobs.get(result.id);
    const track = state.tracks.find(track => track.id === (job?.trackId || result.id));
    if (track && !track.hidden && !ownedIds.has(track.id)) { owned.push(track); ownedIds.add(track.id); }
  }
  if (owned.length) {
    content.append(textElement('h2', 'search-section-title', 'В твоей библиотеке'));
    for (const track of owned) {
      const row = trackRow(track, owned);
      const copy = row.querySelector('.track-copy');
      const blocked = [...state.addJobs.values()].some(job => job.trackId === track.id && job.blocked);
      copy.append(textElement('span', 'discovery-play-label', track.supported === false ? 'Недоступно' : blocked ? 'Готово · нажми «Играть»' : 'Играть'));
      content.append(row);
    }
  }
  const seen = new Set();
  const active = [...state.addJobs.values()].find(job => job.active);
  const appendResult = result => {
    if (!result.id || seen.has(result.id)) return;
    seen.add(result.id);
    const job = state.addJobs.get(result.id);
    const saved = state.tracks.find(track => track.id === (job?.trackId || result.id));
    if (saved && !saved.hidden) return;
    const display = saved || result;
    const visibility = saved ? state.visibilityJobs.get(saved.id) : null;
    const row = document.createElement('article'); row.className = 'discovery-row'; row.dataset.importId = result.id;
    const select = textElement('button', 'discovery-select', ''); select.type = 'button';
    const art = textElement('span', 'track-art', ''); art.setAttribute('aria-hidden', 'true'); decorateTrackArt(art, display);
    const copy = textElement('span', 'track-copy', '');
    copy.append(textElement('span', 'track-title', display.title), textElement('span', 'track-performer', display.performer || display.artist || 'YouTube'));
    if (result.duration_seconds > 0) copy.append(textElement('span', 'secondary discovery-duration', clock(result.duration_seconds)));
    const label = saved?.hidden ? visibility?.pending ? 'Возвращаем…' : visibility?.error ? `Повторить · ${visibility.error}` : 'Скрыта · Вернуть и включить' : job?.active ? job.message : job?.error ? `Повторить · ${job.error}` : active ? 'Дождись добавления текущей песни' : 'Добавить и включить';
    copy.append(textElement('span', `discovery-play-label${job?.error ? ' import-error' : ''}`, label));
    select.append(art, copy); select.disabled = saved?.hidden ? Boolean(visibility?.pending) : Boolean(job?.active || (active && active.id !== result.id));
    select.setAttribute('aria-label', `${label}: ${result.title} — ${result.artist || 'YouTube'}`);
    select.addEventListener('click', () => {
      const selection = window.getSelection?.();
      if (selection?.toString() && select.contains(selection.anchorNode)) return;
      if (saved?.hidden) setTrackVisibility(saved, false, { play: true }); else addMusic(result);
    });
    row.append(select); content.append(row);
  };
  const pending = [...state.addJobs.values()].filter(job => job.active && !results.some(result => result.id === job.id));
  if (pending.length) { content.append(textElement('h2', 'search-section-title', 'Добавление')); pending.forEach(job => appendResult(job.result)); }
  const remote = results.filter(result => !state.tracks.some(track => track.id === (state.addJobs.get(result.id)?.trackId || result.id) && !track.hidden));
  if (remote.length) { content.append(textElement('h2', 'search-section-title', linkId ? 'По ссылке' : 'В YouTube')); remote.forEach(appendResult); }
  $('discover-results').replaceChildren(content);
}

function updateDiscoverInput() {
  state.searchRequest++;
  state.searchQuery = $('discover-query').value.trim(); state.searchResults = [];
  try { $('discover-submit').textContent = discoveryTarget(state.searchQuery).kind === 'link' ? 'Добавить песню' : 'Найти'; }
  catch { $('discover-submit').textContent = 'Найти'; }
  $('discover-status').textContent = state.searchQuery ? 'Сначала покажем песни из твоей библиотеки.' : 'Введи название, исполнителя или ссылку YouTube.';
  renderDiscover();
}

async function searchMusic(event) {
  event.preventDefault();
  const query = $('discover-query').value.trim();
  const requestId = ++state.searchRequest;
  state.searchQuery = query; state.searchResults = []; renderDiscover();
  try {
    if (query.length < 2) throw new Error('Напиши хотя бы 2 символа.');
    const target = discoveryTarget(query);
    if (target.kind === 'search' && query.length > 150) throw new Error('Для поиска — до 150 символов. Ссылка YouTube может быть длиннее.');
    if (query.length > 300) throw new Error('Сократи ссылку до 300 символов.');
    state.searchRecents = rememberSearch(searchStorage(), state.userId, query, state.searchRecents); renderSearchRecents();
    if (target.kind === 'link') {
      const id = discoveryIdentity(target.url);
      if (!id) throw new Error('Нужна ссылка на отдельную песню YouTube.');
      $('discover-status').textContent = 'Песня и состояние добавления появятся ниже.';
      await addMusic({ id, url: `https://www.youtube.com/watch?v=${id}`, title: 'Песня по ссылке YouTube', artist: '' });
      return;
    }
    $('discover-status').textContent = 'Ищем в YouTube…';
    if (state.searchFlight) { try { await state.searchFlight; } catch {} }
    if (requestId !== state.searchRequest) return;
    const flight = request(`/api/search?q=${encodeURIComponent(query)}`); state.searchFlight = flight;
    let data;
    try { data = await flight; } finally { if (state.searchFlight === flight) state.searchFlight = null; }
    if (requestId !== state.searchRequest) return;
    if ((data.results || []).some(result => result.in_library && !state.tracks.some(track => track.id === result.id))) await refreshLibrary();
    if (requestId !== state.searchRequest) return;
    state.searchResults = [...new Map((data.results || []).map(result => [result.id, result])).values()]; renderDiscover();
    const count = state.searchResults.length + localSearchTracks(state.tracks, query).length;
    $('discover-status').textContent = count ? 'Нажми на песню, чтобы включить или добавить её.' : 'Ничего не нашлось. Попробуй другое название.';
  } catch (error) { if (requestId === state.searchRequest) $('discover-status').textContent = error.message; }
}

async function addMusic(result) {
  const id = discoveryIdentity(result.url) || result.id;
  if (!/^[A-Za-z0-9_-]{11}$/.test(id || '')) return;
  const intent = noteMusicSelection();
  const owner = state.userId, generation = state.sessionGeneration;
  const previous = state.addJobs.get(id);
  const saved = state.tracks.find(track => track.id === (previous?.trackId || id));
  if (saved) {
    if (saved.hidden) { await setTrackVisibility(saved, false, { play: true }); return; }
    if (saved.supported === false) { renderDiscover(); return; }
    setContext([saved.id], false, saved.id);
    if (state.current?.id === saved.id) { if (state.audio?.paused) togglePlay(); } else playTrack(saved);
    return;
  }
  if (previous?.active && previous.owner === owner && previous.generation === generation) { previous.intent = intent; renderDiscover(); return; }
  if ([...state.addJobs.values()].some(job => job.active && job.owner === owner && job.generation === generation)) {
    state.addJobs.set(id, { id, result: { ...result, id }, active: false, error: 'Сейчас добавляется другая песня. Дождись завершения и нажми ещё раз.', owner, generation, intent });
    renderDiscover(); return;
  }
  const entry = { id, result: { ...result, id }, active: true, message: 'Отправляем на добавление…', intent, owner, generation };
  const currentEntry = () => state.userId === owner && state.sessionGeneration === generation && state.addJobs.get(id) === entry;
  state.addJobs.set(id, entry); renderDiscover();
  try {
    let { job } = await request('/api/library/add', { url: `https://www.youtube.com/watch?v=${id}` });
    if (!currentEntry()) return;
    const deadline = Date.now() + 15 * 60 * 1000;
    while (job.status !== 'done' && job.status !== 'error') {
      const message = job.stage === 'downloading' ? 'Получаем MP3…' : job.stage === 'uploading' ? 'Сохраняем в библиотеку…' : job.message || 'В очереди на добавление…';
      if (entry.message !== message) { entry.message = message; renderDiscover(); }
      if (Date.now() > deadline) throw new Error('Добавление продолжается. Нажми ещё раз, чтобы проверить.');
      await new Promise(resolve => setTimeout(resolve, 1500));
      if (!currentEntry()) return;
      ({ job } = await request(`/api/jobs/${encodeURIComponent(job.id)}`));
      if (!currentEntry()) return;
    }
    if (job.status === 'error') throw new Error(job.message || 'Не удалось добавить. Попробуй ещё раз.');
    entry.trackId = job.track_id;
    if (!await refreshLibrary() || !currentEntry()) return;
    const track = state.tracks.find(track => track.id === job.track_id);
    if (!track) throw new Error('Песня сохранена. Обнови библиотеку, чтобы включить её.');
    entry.active = false; entry.message = 'Добавлено'; renderDiscover();
    if (state.musicIntent === entry.intent) {
      setContext([track.id], false, track.id);
      playTrack(track, false, () => { if (currentEntry()) { entry.blocked = true; renderDiscover(); } });
    }
  } catch (error) { if (currentEntry()) entry.error = error.message; }
  finally { entry.active = false; if (currentEntry()) renderDiscover(); }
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
$('open-artist-topic').addEventListener('click', event => {
  const threadId = state.artistTopics.get(state.selectedArtist);
  if (!Number.isSafeInteger(threadId) || threadId <= 0) { event.preventDefault(); return; }
  if (typeof telegram?.openTelegramLink !== 'function') return;
  try { telegram.openTelegramLink(`https://t.me/Musica_Downloadbot/${threadId}`); event.preventDefault(); } catch {}
});
function leaveHiddenLibrary() {
  const previous = state.hiddenReturnFilters;
  state.onlyHidden = false; state.hiddenReturnFilters = null;
  if (previous) {
    $('search').value = previous.search; $('artist-filter').value = previous.artist;
    state.onlyFavorites = previous.favorites; $('favorites-filter').setAttribute('aria-pressed', String(state.onlyFavorites));
  }
}

function canGoBack() {
  return Boolean(topSheet() || (state.tab === 'artists' && state.selectedArtist !== null) || (state.tab === 'playlists' && state.selectedPlaylist !== null) || (state.tab === 'library' && state.onlyHidden));
}

function goBack() {
  const sheet = topSheet();
  if (sheet) { closeSheet(sheet); return; }
  if (state.tab === 'artists' && state.selectedArtist !== null) {
    state.selectedArtist = null; renderLibrary();
    scrollPageTo({ top: state.artistListScrollY, behavior: 'instant' }); return;
  }
  if (state.tab === 'playlists' && state.selectedPlaylist !== null) {
    state.selectedPlaylist = null; renderPlaylists();
    scrollPageTo({ top: state.playlistListScrollY || 0, behavior: 'instant' }); return;
  }
  if (state.tab === 'library' && state.onlyHidden) { leaveHiddenLibrary(); renderLibrary(); scrollPageTo({ top: 0, behavior: 'instant' }); }
}

function syncBackButton() {
  const available = canGoBack();
  $('page-back').hidden = !available || Boolean(topSheet()) || (state.tab === 'artists' && state.selectedArtist !== null) || (state.tab === 'playlists' && state.selectedPlaylist !== null);
  if (available) telegram?.BackButton?.show(); else telegram?.BackButton?.hide();
}

$('back-to-artists').addEventListener('click', goBack);
$('back-to-playlists').addEventListener('click', goBack);
$('page-back').addEventListener('click', goBack);
$('hidden-filter').addEventListener('click', () => {
  if (state.onlyHidden) { goBack(); return; }
  state.hiddenReturnFilters = { search: $('search').value, artist: $('artist-filter').value, favorites: state.onlyFavorites };
  state.onlyHidden = true; state.onlyFavorites = false; state.selectedArtist = null;
  $('search').value = ''; $('artist-filter').value = ''; $('favorites-filter').setAttribute('aria-pressed', 'false');
  switchTab('library');
});
$('favorites-filter').addEventListener('click', () => {
  if (state.onlyHidden) { leaveHiddenLibrary(); state.onlyFavorites = false; }
  state.onlyFavorites = !state.onlyFavorites;
  $('favorites-filter').setAttribute('aria-pressed', String(state.onlyFavorites)); renderLibrary();
});
$('sort-order').addEventListener('change', () => { state.preferences.sort = $('sort-order').value; savePreferences(); renderLibrary(); });
$('create-playlist').addEventListener('click', () => playlistNameForm());
$('playlist-rename').addEventListener('click', () => playlistNameForm(state.playlists.find(item => item.id === state.selectedPlaylist)));
$('playlist-play').addEventListener('click', () => {
  noteMusicSelection();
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
    closeSheet($('action-dialog')); renderPlaylists();
  }));
  content.append(actionButton('Отмена', () => closeSheet($('action-dialog'))));
});
function toggleShuffle() {
  state.preferences.shuffle = !state.preferences.shuffle;
  if (state.preferences.shuffle) setContext(shuffledQueue(state.preferences.context, state.preferences.contextTrack), false, state.preferences.contextTrack);
  savePreferences(); renderPreferences();
}
$('shuffle').addEventListener('click', toggleShuffle);
$('collection-shuffle').addEventListener('click', toggleShuffle);
$('collection-play').addEventListener('click', playCollection);
$('repeat').addEventListener('click', () => { const modes = ['off', 'all', 'one']; state.preferences.repeat = modes[(modes.indexOf(state.preferences.repeat) + 1) % 3]; savePreferences(); renderPreferences(); });
$('show-queue').addEventListener('click', openQueue);
$('library-queue').addEventListener('click', openQueue);
$('library-refresh').addEventListener('click', async () => { const button = $('library-refresh'); button.disabled = true; try { if (await refreshLibrary()) notice('Библиотека обновлена'); } catch (error) { notice(error.message); } finally { button.disabled = false; } });
$('current-actions').addEventListener('click', () => { if (state.preview) openTrackActions(state.preview, null, state.previewContext.map(id => state.tracks.find(track => track.id === id)).filter(Boolean)); });
$('close-action').addEventListener('click', () => closeSheet($('action-dialog')));
$('action-dialog').addEventListener('close', () => { if (!$('action-dialog').open) { state.actionView = null; state.queueRevision++; } });
$('discover-form').addEventListener('submit', searchMusic);
$('discover-query').addEventListener('input', updateDiscoverInput);
$('close-notice').addEventListener('click', () => { $('notice').hidden = true; });
let searchFrame;
$('search').addEventListener('input', () => { cancelAnimationFrame(searchFrame); searchFrame = requestAnimationFrame(renderLibrary); });
$('artist-filter').addEventListener('change', renderLibrary);
$('empty-action').addEventListener('click', () => {
  if (state.tab === 'artists' && !state.artistTopics.size) { switchTab('library'); return; }
  if (state.tracks.length) { $('search').value = ''; $('artist-filter').value = ''; state.onlyFavorites = false; state.selectedArtist = null; $('favorites-filter').setAttribute('aria-pressed', 'false'); renderLibrary(); }
  else switchTab('discover');
});
$('refresh-stats').addEventListener('click', () => loadStats());
$('stats-to-library').addEventListener('click', () => switchTab('library'));
document.querySelectorAll('[data-tab]').forEach(button => button.addEventListener('click', () => { if (button.dataset.tab === 'artists') state.selectedArtist = null; switchTab(button.dataset.tab, { root: true }); }));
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
  if (state.current) openFullPlayer(state.current, state.preferences.context.map(id => state.tracks.find(track => track.id === id)).filter(Boolean));
});
$('close-track-details').addEventListener('click', () => closeSheet($('track-details')));
$('full-play').addEventListener('click', () => {
  noteMusicSelection();
  if (!state.preview || state.preview.supported === false) return;
  state.previewFollowsCurrent = true;
  if (state.preview.id === state.current?.id) togglePlay();
  else {
    setContext(state.previewContext, true, state.preview.id);
    playTrack(state.preview);
  }
});
$('full-previous').addEventListener('click', () => { if (state.preview?.id === state.current?.id) { state.previewFollowsCurrent = true; stepTrack(-1); } });
$('full-next').addEventListener('click', () => { if (state.preview?.id === state.current?.id) { state.previewFollowsCurrent = true; stepTrack(1); } });
$('full-favorite').addEventListener('click', async () => {
  const track = state.preview; if (!track) return;
  $('full-favorite').disabled = true;
  try {
    const result = await request('/api/favorites', { track_id: track.id, favorite: !state.favorites.has(track.id) });
    state.favorites = new Set(result.track_ids); renderLibrary(); renderPlaylists(); updateTrackDetails();
  } catch (error) { $('output-status').textContent = error.message; $('output-status').hidden = false; }
  finally { $('full-favorite').disabled = false; }
});
$('output-device').addEventListener('click', () => {
  if (state.preview?.id !== state.current?.id || !state.audio) return;
  const guidance = () => { $('output-status').textContent = 'Выбери AirPlay или Bluetooth в Пункте управления iPhone либо в системных настройках звука. Доступность устройств зависит от Telegram и браузера.'; $('output-status').hidden = false; };
  try {
    if (typeof state.audio.webkitShowPlaybackTargetPicker === 'function') { state.audio.webkitShowPlaybackTargetPicker(); return; }
    if (typeof state.audio.remote?.prompt === 'function') { state.audio.remote.prompt().catch(guidance); return; }
  } catch {}
  guidance();
});
for (const id of ['seek', 'full-seek']) {
  const slider = $(id);
  const canUse = () => state.audio && (id === 'seek' || state.preview?.id === state.current?.id);
  slider.addEventListener('input', () => {
    if (!canUse()) return;
    if (!state.seeking) { noteMusicSelection(); state.reporter?.transition('seek', state.audio.currentTime); }
    state.seeking = true; state.seekTarget = Number(slider.value);
    $(id === 'seek' ? 'elapsed' : 'full-elapsed').textContent = clock(slider.value);
  });
  slider.addEventListener('change', () => {
    if (!canUse() || !Number.isFinite(state.audio.duration)) return;
    state.seeking = false; state.seekTarget = null;
    state.audio.currentTime = Math.max(0, Math.min(state.audio.duration, Number(slider.value)));
    if (!state.audio.seeking && !state.audio.paused) state.reporter?.playing(state.audio.currentTime);
  });
}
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
const layoutObserver = new ResizeObserver(measurePlayer);
layoutObserver.observe($('now-playing'));
layoutObserver.observe($('bottom-nav'));
const topSheet = () => [...document.querySelectorAll('dialog[open]')].at(-1);
for (const dialog of [$('track-details'), $('action-dialog')]) {
  bindSheetGestures(dialog, { isTop: () => topSheet() === dialog, canDrag: () => !dialog.classList.contains('sheet-closing') && !document.activeElement?.matches('input:not([type="range"]):not([type="button"]):not([type="submit"]),textarea,select') });
  dialog.addEventListener('close', syncBackButton);
}
telegram?.BackButton?.onClick(goBack);
bindBackGesture(document, {
  canGoBack: () => canGoBack() && !topSheet() && !document.activeElement?.matches('input,textarea,select'),
  goBack,
});
window.addEventListener('resize', updateKeyboardLayout);
window.visualViewport?.addEventListener('resize', updateKeyboardLayout);
window.visualViewport?.addEventListener('scroll', updateKeyboardLayout);
document.addEventListener('focusin', () => requestAnimationFrame(updateKeyboardLayout));
document.addEventListener('focusout', () => requestAnimationFrame(updateKeyboardLayout));
updateKeyboardLayout();
if (telegram) {
  telegram.ready();
  telegram.expand();
  telegram.enableVerticalSwipes?.();
  if (telegram.isVersionAtLeast?.('8.0') && telegram.requestFullscreen) { try { telegram.requestFullscreen(); } catch {} }
  try { telegram.setHeaderColor('#121212'); telegram.setBackgroundColor('#121212'); telegram.setBottomBarColor?.('#181818'); } catch {}
  telegram.onEvent('contentSafeAreaChanged', updateTelegramInsets);
  telegram.onEvent('safeAreaChanged', updateTelegramInsets);
  telegram.onEvent('fullscreenChanged', updateTelegramInsets);
  telegram.onEvent('viewportChanged', updateKeyboardLayout);
  updateTelegramInsets();
}
initialize();
