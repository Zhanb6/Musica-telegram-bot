import { PreferenceSync } from './sync.mjs';
import { ownedResume, readResume, writeResume, newestResume, playbackFailure } from './resume.mjs';
import { RecognitionRecorder } from './recognition.mjs';
import { PlaylistTransfer } from './transfer.mjs';
import { bindQueueDrag } from './queue_drag.mjs';
import { bindQueueSwipe } from './queue_swipe.mjs';
import { pageScrollPosition, scrollPageTo } from './modal_scroll.mjs';
import { bindBackGesture } from './navigation.mjs';
import { bindSheetGestures, openSheet, closeSheet } from './sheet_gestures.mjs';
import { activeLyric } from './lyrics.mjs';
import { youtubeCover, squareCover, collectionCovers } from './artwork.mjs';
import { PlaybackReporter, SerialTransport, scopedTransport } from './telemetry.mjs';
import { previewPlayback } from './preview.mjs';
import { keyboardViewport, keyboardEditorFrame } from './viewport.mjs';
import { libraryTracks, groupArtists, ownedArtistTopics } from './library.mjs';
import { discoveryTarget, discoveryIdentity, localSearchTracks, matchesSearch, searchQueries, readSearchRecents, rememberSearch, clearSearches } from './discovery.mjs';
import { PREFERENCE_LIMIT, validatePreferences, nextPlayback, consumeQueuedRequest, queueRequestIsCurrent, shuffledQueue, upcomingPlayback, moveUpcoming } from './preferences.mjs';

const $ = id => document.getElementById(id);
const telegram = window.Telegram?.WebApp;
const BOT_LAUNCH_URL = 'https://t.me/Musica_Downloadbot?start=player';
const state = {
  csrf: null, sessionGeneration: 0, sync: null, resume: null, localResume: null, resumeBucket: '', hasPlayedCurrent: false, mediaLastPosition: 0, trackErrors: new Map(), tracks: [], filtered: [], collectionTracks: [], tab: 'artists', period: '7d',
  current: null, currentFromQueue: false, audio: null, reporter: null, detachAudio: null, generation: 0, allowAutoAdvance: false, finishPlayback: null,
  seeking: false, seekTarget: null, statsRequest: 0,
  lyricsOpen: false, lyricsCache: new Map(), lyricsShown: null, lyricsLine: -1, lyricsTouched: 0,
  userId: null, preferences: { queue: [], context: [], contextTrack: null, shuffle: false, repeat: 'off', sort: 'recent' },
  libraryChild: null, history: { items: [], cursor: null, loaded: false, pending: false, request: 0, error: '' }, mix: newMix(), queueDragCleanups: [], queueUndo: null, recognition: null, recognitionEpoch: 0, recognitionAbort: null, selectedArtist: null, artistListScrollY: 0, playlistListScrollY: 0, artistTopics: new Map(), preview: null, previewContext: [], previewFollowsCurrent: false, actionView: null, queueRevision: 0, favorites: new Set(), onlyFavorites: false, onlyHidden: false, hiddenReturnFilters: null, visibilityJobs: new Map(), playlists: [], selectedPlaylist: null, searchRequest: 0, searchQuery: '', searchResults: [], searchRecents: [], searchFlight: null, musicIntent: 0, addJobs: new Map(),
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

function notice(message, done = false) {
  $('notice').classList.toggle('done', done);
  $('notice-text').textContent = message;
  $('notice').hidden = false;
}

function authFailed(message, title = 'Открой плеер через бота') {
  state.backGesture?.cancel();
  state.transfer?.reset();
  recordResume(true);
  if (state.sleep) cancelSleep();
  state.sessionGeneration++; state.sync?.dispose(); cancelRecognition(); state.reporter?.abandon();
  state.allowAutoAdvance = false; state.finishPlayback = null;
  state.audio?.pause();
  state.csrf = null;
  syncSystemMedia();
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

async function request(path, payload, { keepalive = false, formData = false, signal, method } = {}) {
  const owner = state.userId, generation = state.sessionGeneration, csrf = state.csrf;
  const headers = {};
  if (payload !== undefined) {
    if (!formData) headers['Content-Type'] = 'application/json';
    if (state.csrf && path !== '/api/auth') headers['X-CSRF-Token'] = state.csrf;
  }
  const response = await fetch(path, {
    method: method || (payload === undefined ? 'GET' : 'POST'), headers, credentials: 'same-origin',
    ...(payload === undefined ? {} : { body: formData ? payload : JSON.stringify(payload) }), keepalive, ...(signal ? { signal } : {}),
  });
  let body;
  try { body = await response.json(); }
  catch { body = {}; }
  if (!response.ok) {
    const error = new Error(body.error?.message || 'Не удалось подключиться. Попробуй ещё раз.');
    error.status = response.status;
    error.code = body.error?.code; error.state = body.state;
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
  const failure = state.trackErrors?.get(track.id);
  if (failure) { row.dataset.failure = 'true'; copy.append(textElement('span', 'track-failure', failure.message), textElement('span', 'discovery-play-label track-retry-label', 'Повторить')); play.setAttribute('aria-label', `Повторить: ${track.title}. ${failure.message}`); }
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
    if (state.trackErrors?.has(track.id)) { if (state.current?.id !== track.id) setContext(queue.map(item => item.id), !preserveOrder, track.id); retryTrack(track); return; }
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
  const search = $('search').value.trim();
  const artist = $('artist-filter').value;
  state.filtered = state.tracks.filter(track => (
    !track.duplicate_of && (state.onlyHidden ? track.hidden === true : track.hidden !== true)
    && (!artist || track.artist === artist)
    && (!state.onlyFavorites || state.favorites.has(track.id))
    && (!state.onlyWeek || addedThisWeek(track))
    && (!search || matchesSearch(track, search))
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
    ? state.filtered.filter(track => track.artist === state.selectedArtist) : state.filtered;
  if (!showingArtists && (!state.libraryRows || state.libraryRows.length !== visibleTracks.length || visibleTracks.some((track, index) => track !== state.libraryRows[index]))) {
    const fragment = document.createDocumentFragment();
    for (const track of visibleTracks) fragment.append(trackRow(track, visibleTracks));
    $('track-list').replaceChildren(fragment); state.libraryRows = [...visibleTracks];
    if (state.selection) renderSelection();
  }
  $('track-list').hidden = $('select-tracks').hidden = showingArtists;
  const cards = document.createDocumentFragment();
  if (showingArtists) for (const group of groups) {
    const card = document.createElement('button');
    card.className = 'artist-card';
    const art = textElement('span', 'track-art', ''); art.setAttribute('aria-hidden', 'true'); decorateTrackArt(art, group.tracks[0]);
    const copy = textElement('span', 'artist-card-copy', '');
    copy.append(textElement('strong', 'artist-card-name', group.name), textElement('span', 'artist-card-count', `${group.tracks.length} ${plural(group.tracks.length, ['песня', 'песни', 'песен'])}`));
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
  $('library-empty').hidden = (showingArtists ? groups.length : visibleTracks.length) > 0;
  const filtered = state.tracks.length > 0;
  $('empty-title').textContent = state.onlyWeek && !state.onlyFavorites && !search && !artist ? 'За неделю ничего нового' : state.onlyFavorites && !search && !artist ? 'Сохрани любимые песни' : filtered ? 'Ничего не нашлось' : 'Пока нет музыки';
  $('empty-message').textContent = state.onlyWeek ? 'Здесь будут песни, добавленные за последние 7 дней.' : state.onlyFavorites ? 'Переключись на «Песни», открой ··· и добавь любимые треки в избранное.' : filtered ? 'Измени поиск или сбрось фильтры, чтобы увидеть больше музыки.' : 'Найди и добавь первую песню во вкладке «Поиск».';
  const hiddenEmpty = state.onlyHidden && !state.tracks.some(track => track.hidden);
  $('empty-action').hidden = Boolean(hiddenEmpty);
  if (hiddenEmpty) { $('empty-title').textContent = 'Нет скрытых песен'; $('empty-message').textContent = 'Скрой песню через меню ···. Здесь её можно будет вернуть.'; }
  const noTopics = artistTab && !state.artistTopics.size;
  if (noTopics) { $('empty-title').textContent = 'Пока нет тем артистов'; $('empty-message').textContent = 'Здесь будут артисты с темой в твоём Telegram. Все сохранённые песни доступны в разделе «Песни».'; }
  $('empty-action').replaceChildren(document.createTextNode(noTopics ? 'Открыть все песни ' : filtered ? 'Сбросить фильтры ' : 'Найти музыку '), icon('arrow'));

}

function addedThisWeek(track) {
  return Date.parse(track.added_at) > Date.now() - 7 * 86400000;
}

function setWeekFilter(enabled) {
  state.onlyWeek = enabled; $('week-filter').setAttribute('aria-pressed', String(enabled));
}

function startSelection() {
  state.selection = new Set(); document.body.classList.add('selecting'); $('selection-bar').hidden = false;
  renderSelection(); syncBackButton();
}

function endSelection() {
  if (!state.selection) return;
  state.selection = null; document.body.classList.remove('selecting'); $('selection-bar').hidden = true;
  renderSelection(); syncBackButton();
}

function selectedTracks() {
  const tracks = new Map(state.tracks.map(track => [track.id, track]));
  return [...state.selection || []].map(id => tracks.get(id)).filter(Boolean);
}

function renderSelection() {
  const selection = state.selection;
  for (const row of $('track-list').querySelectorAll('.track-row')) {
    const more = row.querySelector('.row-more'), title = row.querySelector('.track-title').textContent;
    row.classList.toggle('selected', Boolean(selection?.has(row.dataset.trackId)));
    more.setAttribute('aria-label', `${selection ? 'Выбрать' : 'Действия'}: ${title}`);
    if (selection) more.setAttribute('aria-pressed', String(selection.has(row.dataset.trackId))); else more.removeAttribute('aria-pressed');
  }
  if (!selection) return;
  const count = selectedTracks().length;
  $('selection-count').textContent = count ? `${plural(count, ['Выбрана', 'Выбраны', 'Выбрано'])} ${count} ${plural(count, ['песня', 'песни', 'песен'])}` : 'Выбери песни';
  for (const id of ['selection-playlist', 'selection-queue', 'selection-delete']) $(id).disabled = !count;
  const visible = state.libraryRows || [];
  $('selection-all').textContent = visible.length && visible.every(track => selection.has(track.id)) ? 'Снять все' : 'Выбрать все';
}

function toggleSelected(id) {
  if (!state.selection.delete(id)) state.selection.add(id);
  renderSelection();
}

function toggleAllSelected() {
  const ids = (state.libraryRows || []).map(track => track.id), selected = ids.every(id => state.selection.has(id));
  for (const id of ids) if (selected) state.selection.delete(id); else state.selection.add(id);
  renderSelection();
}

function queueSelected() {
  const ids = selectedTracks().filter(track => track.supported !== false).map(track => track.id);
  noteMusicSelection();
  if (!ids.length || setManualQueue([...state.preferences.queue, ...ids]) === false) return;
  endSelection(); notice(`Добавлено в очередь: ${ids.length}`, true);
}

function renderCollectionHeader(showingArtists) {
  const favorite = state.onlyFavorites;
  const artist = state.tab === 'artists';
  $('collection-hero').classList.toggle('favorites-collection', favorite);
  $('hidden-filter').textContent = ['Скрытые', state.tracks.filter(track => track.hidden && !track.duplicate_of).length || ''].join(' ').trim();
  $('hidden-filter').setAttribute('aria-pressed', String(state.onlyHidden));
  const title = state.onlyHidden ? 'Скрытые песни' : artist && state.selectedArtist ? state.selectedArtist : showingArtists ? favorite ? 'Любимые артисты' : 'Артисты' : favorite ? 'Любимые треки' : state.onlyWeek ? 'Добавлено за неделю' : 'Моя музыка';
  $('library-title').textContent = title;
  $('collection-kicker').textContent = artist && !state.onlyHidden && !favorite && (state.selectedArtist === null || state.artistTopics.has(state.selectedArtist)) ? 'Темы в Telegram' : '';
  renderCollectionArt(favorite, artist);
  $('library-description').textContent = state.onlyHidden ? 'Их можно слушать или вернуть в библиотеку.' : '';
  const count = state.collectionTracks.length;
  const artists = showingArtists ? new Set(state.collectionTracks.map(track => track.artist)).size : 0;
  $('library-count').textContent = `${artists ? `${artists} ${plural(artists, ['артист', 'артиста', 'артистов'])} · ` : ''}${count} ${plural(count, ['песня', 'песни', 'песен'])}`;
  renderCollectionPlayback();
}

function renderCollectionArt(favorite, artist) {
  const element = $('collection-art');
  const selected = artist && state.selectedArtist !== null;
  const mode = favorite ? 'favorite' : selected ? 'artist' : artist ? 'overview' : 'collage';
  // Songs of one album share a cover, so different artists go first.
  const seen = new Set();
  const firsts = state.collectionTracks.filter(track => !seen.has(track.artist) && seen.add(track.artist));
  const tracks = mode === 'artist'
    ? collectionCovers(state.tracks.filter(track => !track.hidden), state.selectedArtist).slice(0, 1)
    : mode === 'collage' ? collectionCovers([...firsts, ...state.collectionTracks])
    : mode === 'overview' ? collectionCovers(firsts) : [];
  const key = JSON.stringify([mode, selected ? state.selectedArtist : null, tracks.map(track => [track.id, track.artist])]);
  if (element.dataset.collectionKey === key) return;
  element.dataset.collectionKey = key;
  element.classList.toggle('cover-collage', mode === 'collage' || tracks.length > 0 && mode === 'overview');
  element.classList.toggle('single-cover', tracks.length === 1);
  element.classList.toggle('artist-cover', mode === 'artist');
  if (mode === 'favorite' || mode === 'overview' && !tracks.length) { element.replaceChildren(icon(mode === 'favorite' ? 'heart' : 'artists')); return; }
  const tiles = document.createDocumentFragment();
  const count = mode === 'artist' || tracks.length === 1 ? 1 : 4;
  for (let index = 0; index < count; index++) {
    const tile = textElement('span', 'track-art collection-tile', ''); tile.setAttribute('aria-hidden', 'true');
    if (tracks[index]) decorateTrackArt(tile, tracks[index]);
    else { decorateArt(tile, mode === 'artist' ? state.selectedArtist : `Musica ${index}`); if (mode !== 'artist') tile.textContent = 'm.'; }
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
  for (const row of document.querySelectorAll('#track-list .track-row, #playlist-tracks .track-row, #action-content .track-row, #discover-results .track-row, #history-list .track-row, #mix-list .track-row')) {
    const current = row.dataset.trackId === state.current?.id;
    if (!current && !row.classList.contains('current')) continue;
    row.classList.toggle('current', current);
    const button = row.querySelector('.track-action');
    if (button && !button.disabled) {
      const track = state.tracks.find(item => item.id === row.dataset.trackId);
      if (!track) continue;
      button.setAttribute('aria-pressed', String(Boolean(current && playing)));
      const failure = state.trackErrors?.get(track.id);
      button.setAttribute('aria-label', failure ? `Повторить: ${track.title}. ${failure.message}` : `${current && playing ? 'Играет' : 'Играть'}: ${track.title} — ${track.performer || track.artist}`);
      const label = row.querySelector('.discovery-play-label'); if (label) label.textContent = current && playing ? 'Играет' : 'Играть';
    }
  }
  updateTrackDetails();
  renderCollectionPlayback(); renderContinue(); if (!state.preview) renderTrackFailure(); syncSystemMedia();
}

function renderProgress() {
  const audio = state.audio;
  if (!audio) return;
  const duration = Number.isFinite(audio.duration) ? audio.duration : state.current?.duration_seconds || 0;
  const position = Math.max(0, Number(state.seeking && state.seekTarget !== null ? state.seekTarget : playbackPosition()) || 0);
  $('elapsed').textContent = clock(position);
  $('duration').textContent = duration > 0 ? clock(duration) : '—:—';
  $('mini-time').textContent = `${clock(position)} / ${duration > 0 ? clock(duration) : '—:—'}`;
  $('mini-progress-fill').style.width = `${duration > 0 ? Math.min(100, Math.max(0, position / duration * 100)) : 0}%`;
  $('seek').disabled = !(duration > 0);
  $('seek').max = String(duration || 100);
  if (!state.seeking) $('seek').value = String(position);
  $('seek').setAttribute('aria-valuetext', `${clock(position)} из ${clock(duration)}`);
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
  recordResume(true);
  state.reporter?.sample(state.audio.currentTime, state.audio.playbackRate);
  state.reporter?.close(playbackPosition());
  state.detachAudio?.();
  state.finishPlayback = null;
  // Keep the user-activated element attached; replacing it loses WebKit's per-element playback grant.
}

// Another sound in Telegram can make the system reset the media element to zero without a seek.
function playbackPosition() {
  const audio = state.audio, position = Math.max(0, Number(audio?.currentTime) || 0);
  const lost = audio && position < .5 && state.mediaLastPosition > 3 && !audio.ended && !audio.seeking;
  return lost ? state.mediaLastPosition : position;
}

function playTrack(track, fromQueue = false, onBlocked = null, startPosition = 0, { autoplay = true } = {}) {
  if (!state.csrf || track.supported === false) return;
  retireAudio();
  state.autoStarted = false;
  const generation = ++state.generation;
  const owner = state.userId, session = state.sessionGeneration, csrf = state.csrf;
  const reportSession = () => owner === state.userId && session === state.sessionGeneration && csrf === state.csrf;
  const currentReport = () => generation === state.generation && reportSession();
  state.current = track; state.hasPlayedCurrent = false; state.mediaLastPosition = Math.max(0, Number(startPosition) || 0); state.trackErrors.delete(track.id);
  if (state.previewFollowsCurrent) state.preview = track;
  state.currentFromQueue = fromQueue;
  if (autoplay) {
    if (!fromQueue) state.preferences.contextTrack = track.id;
    savePreferences();
  }
  state.seeking = false; state.seekTarget = null;
  const audio = state.audio || document.createElement('audio');
  const attached = audio === state.audio;
  audio.preload = 'metadata';
  audio.setAttribute('playsinline', '');
  audio.setAttribute('x-webkit-airplay', 'allow');
  audio.src = `/api/media/${encodeURIComponent(track.id)}`;
  state.audio = audio; state.allowAutoAdvance = false;
  if (!attached) $('audio-slot').append(audio);
  const reporter = new PlaybackReporter(track.id, scopedTransport(transport, reportSession), {
    onInactive: () => {
      if (!currentReport()) return;
      state.allowAutoAdvance = false; audio.pause();
      setPlayerStatus('Пауза');
      notice('Воспроизведение открыто в другом окне. Нажми на песню заново, чтобы слушать здесь.');
    },
    onError: error => {
      if (!currentReport() || error.status === 401) return;
      notice('Музыка играет, но статистика временно не обновляется. Открой песню заново после восстановления связи.');
    },

  });
  state.reporter = reporter;
  const listeners = [];
  const listen = (event, operation) => {
    const listener = () => { if (currentReport()) operation(); };
    audio.addEventListener(event, listener);
    listeners.push([event, listener]);
  };
  state.detachAudio = () => listeners.forEach(([event, listener]) => audio.removeEventListener(event, listener));
  listen('playing', () => {
    if (audio.paused || audio.ended || audio.readyState < 3) return;
    // iOS may ignore controls set before any audio plays and show its 10 second skips, so set them again.
    if (!state.hasPlayedCurrent) { warmNextTrack(); bindSystemMediaControls(); }
    state.autoSkips = 0; state.allowAutoAdvance = true; state.hasPlayedCurrent = true; state.trackErrors.delete(track.id); recordResume(true, false, true);
    for (const job of state.addJobs.values()) if (job.trackId === track.id) job.blocked = false;
    reporter.playing(audio.currentTime, audio.playbackRate);
    setPlayerStatus('Играет');
    renderPlaybackState();
  });
  listen('ratechange', () => reporter.sample(audio.currentTime, audio.playbackRate));
  listen('timeupdate', () => {
    // WebKit advances currentTime between reads, so compare with a margin.
    const position = playbackPosition();
    if (position > audio.currentTime + 1) { audio.currentTime = position; return; }
    state.mediaLastPosition = audio.currentTime; reporter.sample(audio.currentTime, audio.playbackRate); renderProgress(); recordResume(); checkSleep();
  });
  listen('loadedmetadata', () => {
    if (audio.readyState < 1) return;
    const target = startPosition > 0 ? startPosition : playbackPosition();
    if (target > audio.currentTime + .5) audio.currentTime = Number.isFinite(audio.duration) ? Math.min(target, Math.max(0, audio.duration - .1)) : target;
    startPosition = 0;
    state.mediaLastPosition = audio.currentTime; renderProgress(); measurePlayer();
  });
  listen('pause', () => {
    if (!audio.paused) return;
    if (!audio.ended) state.allowAutoAdvance = false;
    reporter.sample(audio.currentTime, audio.playbackRate);
    reporter.transition('pause', playbackPosition());
    recordResume(true, audio.ended);
    setPlayerStatus(audio.ended ? 'Конец песни' : 'Пауза');
    renderPlaybackState(); renderProgress();
  });
  for (const event of ['waiting', 'stalled']) listen(event, () => {
    if (event === 'stalled' && audio.readyState >= 3) return;
    reporter.sample(audio.currentTime, audio.playbackRate);
    reporter.transition('buffering', playbackPosition());
    setPlayerStatus('Загрузка…', true);
  });
  listen('seeking', () => {
    state.mediaLastPosition = audio.currentTime;
    reporter.transition('seek', audio.currentTime);
    state.seeking = true;
    setPlayerStatus('Перемотка…');
  });
  listen('seeked', () => {
    state.mediaLastPosition = audio.currentTime; recordResume(true);
    state.seeking = false; state.seekTarget = null;
    if (!audio.paused && audio.readyState >= 3) reporter.playing(audio.currentTime, audio.playbackRate);
    setPlayerStatus(audio.paused ? 'Пауза' : 'Играет');
    renderProgress();
  });
  let finished = false;
  state.finishPlayback = () => {
    if (!currentReport() || finished || !audio.ended || !state.hasPlayedCurrent || !state.allowAutoAdvance) return;
    finished = true; state.allowAutoAdvance = false;
    reporter.sample(audio.currentTime, audio.playbackRate);
    reporter.transition('ended', audio.currentTime);
    recordResume(true, true); setPlayerStatus('Конец песни'); renderProgress();
    if (state.sleep && (!state.sleep.at || Date.now() >= state.sleep.at)) { cancelSleep(); return; }
    stepTrack(1, true);
  };
  listen('ended', state.finishPlayback);
  listen('error', () => {
    if (!audio.error) return;
    state.allowAutoAdvance = false;
    reporter.transition('buffering', playbackPosition());
    failTrack(track, audio.error);
    renderPlaybackState();
    // Unattended playback skips a few broken songs; a song chosen by hand shows its error.
    if (state.autoStarted && !state.hasPlayedCurrent && (state.autoSkips || 0) < 3) {
      state.autoSkips = (state.autoSkips || 0) + 1; stepTrack(1, true);
    }
  });
  // Start the native media pipeline synchronously, before library/queue paint work.
  const starting = autoplay ? audio.play() : null;
  refreshQueueView();
  $('player-title').textContent = track.title;
  $('player-artist').textContent = track.performer || track.artist;
  $('show-track-details').setAttribute('aria-label', `Название и исполнитель целиком: ${track.title} — ${track.performer || track.artist}`);
  decorateTrackArt($('player-art'), track);
  $('now-playing').hidden = false;
  $('notice').hidden = true;
  if (autoplay) setPlayerStatus('Загрузка аудио…', true); else setPlayerStatus('Пауза');
  renderPlaybackState();
  renderProgress();
  measurePlayer();
  // Keep play() in the original user gesture for iOS webviews.
  starting?.catch(error => {
    if (!currentReport() || error.name === 'AbortError') return;
    failTrack(track, error);
    setPlayerStatus('Нажми воспроизведение');
    renderPlaybackState();
    if (error.name === 'NotAllowedError') onBlocked?.();
    else notice('Не удалось начать воспроизведение. Попробуй ещё раз.');
  });
}

// The server fetches the next MP3 from Telegram ahead of time, so the handoff has no gap.
function warmNextTrack() {
  const next = nextPlayback(validatePreferences(state.preferences, state.tracks), state.current?.id, { automatic: true });
  if (!next.id || next.id === state.current?.id) return;
  request(`/api/media/${encodeURIComponent(next.id)}`, undefined, { method: 'HEAD' }).catch(() => {});
}

function togglePlay() {
  noteMusicSelection();
  if (!state.audio || !state.current) return;
  if (state.audio.paused || state.audio.ended) {
    if (state.audio.ended) { playTrack(state.current, state.currentFromQueue); return; }
    if (state.reporter?.disabled || state.audio.error) { retryTrack(state.current); return; }
    state.audio.play().catch(() => notice('Нажми воспроизведение ещё раз.'));
  } else { state.allowAutoAdvance = false; state.audio.pause(); }
}

function openFullPlayer(track, context = state.filtered) {
  state.backGesture?.cancel();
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
  const preview = previewPlayback(track, state.current, state.audio, playbackPosition());
  const changed = $('detail-title').dataset.trackId !== track.id;
  $('detail-title').dataset.trackId = track.id;
  if ($('detail-title').textContent !== track.title) $('detail-title').textContent = track.title;
  if ($('detail-artist').textContent !== (track.performer || track.artist)) $('detail-artist').textContent = track.performer || track.artist;
  $('detail-artist').setAttribute('aria-label', `Открыть артиста: ${track.artist}`);
  if (changed) { $('detail-title').scrollTop = 0; $('detail-artist').scrollTop = 0; }
  decorateTrackArt($('full-player-art'), track, true);
  $('detail-duration').textContent = preview.duration ? `Длительность · ${clock(preview.duration)}` : '';
  $('full-player-heading').textContent = preview.isCurrent ? `Сейчас играет${state.sleep ? ` · ${state.sleep.label}` : ''}` : 'Просмотр песни';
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
  renderLyrics(); renderFullProgress(); renderTrackFailure();
}

// Tape moves from the left reel to the right one; its area, not its radius, follows the time.
function renderReels() {
  const slider = $('full-seek'), played = Math.min(1, Math.max(0, Number(slider.value) / Number(slider.max) || 0));
  const radius = share => Math.sqrt(64 + share * 161).toFixed(2);
  $('reel-left').setAttribute('r', radius(1 - played)); $('reel-right').setAttribute('r', radius(played));
}

function renderFullProgress() {
  if (!state.preview) return;
  const preview = previewPlayback(state.preview, state.current, state.audio, playbackPosition());
  $('full-elapsed').textContent = clock(preview.isCurrent && state.seeking && state.seekTarget !== null ? state.seekTarget : preview.position);
  $('full-duration').textContent = clock(preview.duration);
  $('full-seek').disabled = !preview.canSeek;
  $('full-seek').max = String(preview.duration || 100);
  if (!state.seeking || !preview.isCurrent) $('full-seek').value = String(preview.position);
  renderReels();
  $('full-seek').setAttribute('aria-valuetext', `${clock(preview.position)} из ${clock(preview.duration)}`);
  const status = preview.isCurrent ? $('player-status').textContent : state.preview.supported === false ? state.preview.reason || 'Аудио недоступно' : 'Нажми ▶, чтобы начать';
  $('full-status').textContent = ['Играет', 'Пауза'].includes(status) ? '' : status;
  highlightLyric(preview);
}

function renderLyrics() {
  const panel = $('lyrics-panel'), track = state.preview;
  panel.hidden = !state.lyricsOpen; $('full-player-art').hidden = state.lyricsOpen;
  $('show-lyrics').setAttribute('aria-pressed', String(state.lyricsOpen));
  if (!state.lyricsOpen || !track) return;
  if (!state.lyricsCache.has(track.id)) loadLyrics(track);
  const entry = state.lyricsCache.get(track.id);
  if (state.lyricsShown === entry) return;
  state.lyricsShown = entry; state.lyricsLine = -1; state.lyricsTouched = 0;
  panel.classList.toggle('lyrics-plain', !entry.synced);
  if (entry.lines?.length) {
    panel.replaceChildren(...entry.lines.map(line => textElement('p', '', line.text || (entry.synced ? '♪' : ''))));
    if (!entry.synced) panel.prepend(textElement('p', 'lyrics-note', 'Для этой записи нет точного времени строк.'));
  } else {
    panel.replaceChildren(textElement('p', 'lyrics-note', entry.error || (entry.lines ? 'Текст этой песни не найден.' : 'Ищем текст…')));
    if (entry.error) {
      const retry = textElement('button', 'chip', 'Повторить'); retry.type = 'button';
      retry.addEventListener('click', () => { state.lyricsCache.delete(track.id); renderLyrics(); });
      panel.append(retry);
    }
  }
  panel.scrollTop = 0;
}

async function loadLyrics(track) {
  const cache = state.lyricsCache; cache.set(track.id, {});
  let entry;
  try { entry = await request(`/api/lyrics/${encodeURIComponent(track.id)}`); }
  catch (error) { entry = { error: error.message }; }
  if (cache !== state.lyricsCache) return;
  cache.set(track.id, entry);
  if (state.preview?.id === track.id) { renderLyrics(); renderFullProgress(); }
}

function highlightLyric(preview) {
  const entry = state.lyricsShown;
  if (!state.lyricsOpen || !entry?.synced || state.lyricsCache.get(state.preview.id) !== entry) return;
  const position = state.seeking && state.seekTarget !== null ? state.seekTarget : preview.position;
  const index = preview.isCurrent ? activeLyric(entry.lines, position) : -1;
  if (index === state.lyricsLine) return;
  const panel = $('lyrics-panel'), line = panel.children[index];
  panel.children[state.lyricsLine]?.classList.remove('lyric-active');
  state.lyricsLine = index;
  if (!line) return;
  line.classList.add('lyric-active');
  if (Date.now() - state.lyricsTouched < 3000) return;  // The listener is reading another part.
  const smooth = !globalThis.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
  panel.scrollTo({ top: line.offsetTop - (panel.clientHeight - line.offsetHeight) / 2, behavior: smooth ? 'smooth' : 'auto' });
}

function resumeBackgroundPlayback() {
  if (!state.csrf) return;
  checkSleep();
  // Some WebKit hosts defer ended delivery until reactivation. Never restart a paused or blocked song.
  state.finishPlayback?.();
  syncSystemMedia();
}

function cancelSleep() {
  clearTimeout(state.sleep?.timer); state.sleep = null; updateTrackDetails();
}

function startSleep(minutes) {
  cancelSleep();
  if (minutes === null) state.sleep = { at: null, label: 'до конца песни' };
  else {
    const at = Date.now() + minutes * 60000;
    state.sleep = { at, label: `до ${new Date(at).toLocaleTimeString('ru', { hour: '2-digit', minute: '2-digit' })}`, timer: setTimeout(checkSleep, minutes * 60000 + 50) };
  }
  updateTrackDetails();
}

// Page timers may sleep on a locked phone, so playback progress checks the time too.
function checkSleep() {
  if (!state.sleep?.at || Date.now() < state.sleep.at) return;
  cancelSleep();
  if (!state.audio || state.audio.paused) return;
  noteMusicSelection(); state.allowAutoAdvance = false; state.audio.pause();
}

async function loadSystemCover(id) {
  if (state.systemCover?.id === id) return;
  const cover = state.systemCover = { id, image: null };
  cover.image = await squareCover(id);
  if (cover.image && state.systemCover === cover) syncSystemMedia();
}

function syncSystemMedia() {
  const session = globalThis.navigator?.mediaSession;
  if (!session) return;
  const track = state.csrf && state.audio && state.current;
  try {
    if (!track) { session.metadata = null; session.playbackState = 'none'; session.setPositionState?.(); return; }
    const Metadata = globalThis.MediaMetadata;
    const artist = track.performer || track.artist || '', wide = youtubeCover(track.id);
    const square = state.systemCover?.id === track.id ? state.systemCover.image : null, cover = square?.src ?? wide;
    if (Metadata && (session.metadata?.title !== track.title || session.metadata?.artist !== artist || (session.metadata?.artwork?.[0]?.src ?? null) !== cover)) {
      session.metadata = new Metadata({ title: track.title, artist, artwork: cover ? [{ src: cover, sizes: square?.sizes ?? '320x180', type: 'image/jpeg' }] : [] });
    }
    if (wide) loadSystemCover(track.id);
    session.playbackState = state.hasPlayedCurrent && !state.audio.paused && !state.audio.ended ? 'playing' : 'paused';
    if (Number.isFinite(state.audio.duration) && state.audio.duration > 0) session.setPositionState?.({ duration: state.audio.duration, playbackRate: state.audio.playbackRate || 1, position: Math.max(0, Math.min(state.audio.duration, state.audio.currentTime || 0)) });
  } catch {}
}

function bindSystemMediaControls() {
  const session = globalThis.navigator?.mediaSession;
  if (!session?.setActionHandler) return;
  const usable = () => state.csrf && state.current && state.audio;
  const handlers = {
    play: () => { if (usable() && state.audio.paused) togglePlay(); },
    pause: () => { if (!usable()) return; noteMusicSelection(); state.allowAutoAdvance = false; state.audio.pause(); },
    nexttrack: () => { if (usable()) stepTrack(1); },
    previoustrack: () => { if (usable()) stepTrack(-1); },
    seekto: details => {
      if (!usable() || !Number.isFinite(details.seekTime) || !Number.isFinite(state.audio.duration)) return;
      noteMusicSelection(); state.reporter?.transition('seek', state.audio.currentTime);
      state.audio.currentTime = Math.max(0, Math.min(state.audio.duration, details.seekTime));
    },
  };
  for (const name of ['seekbackward', 'seekforward', 'nexttrack', 'previoustrack']) { try { session.setActionHandler(name, null); } catch {} }
  for (const [name, handler] of Object.entries(handlers)) { try { session.setActionHandler(name, handler); } catch {} }
}

function stepTrack(direction, automatic = false) {
  if (!automatic) noteMusicSelection();
  const preferences = validatePreferences(state.preferences, state.tracks);
  const next = nextPlayback(preferences, state.current?.id, { direction, automatic });
  state.preferences = next.preferences;
  savePreferences();
  const track = state.tracks.find(item => item.id === next.id);
  if (track) { playTrack(track, next.fromQueue); state.autoStarted = automatic; }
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
    if (requestId === state.statsRequest) $('stats-loading').hidden = true;
  }
}

function switchTab(tab, { root = false } = {}) {
  state.backGesture?.cancel(); if (state.selection) endSelection();
  if (state.actionView === 'recognition' && tab !== state.tab) { cancelRecognition(); closeSheet($('action-dialog'), { immediate: true }); }
  if (root) {
    state.libraryChild = null;
    if (state.onlyHidden) leaveHiddenLibrary();
    if (tab === 'artists') state.selectedArtist = null;
    if (tab === 'playlists') state.selectedPlaylist = null;
  }
  compactSearchRestore = null;
  state.tab = tab;
  scrollPageTo({ top: 0, behavior: 'instant' });
  $('library-view').hidden = !['library', 'artists'].includes(tab) || Boolean(state.libraryChild);
  $('history-view').hidden = tab !== 'library' || state.libraryChild !== 'history';
  $('mix-view').hidden = tab !== 'library' || state.libraryChild !== 'mix';
  $('stats-view').hidden = tab !== 'library' || state.libraryChild !== 'stats';
  for (const name of ['discover', 'playlists']) $(`${name}-view`).hidden = tab !== name;
  document.querySelectorAll('[data-tab]').forEach(button => {
    button.classList.toggle('active', button.dataset.tab === tab);
    if (button.dataset.tab === tab) button.setAttribute('aria-current', 'page');
    else button.removeAttribute('aria-current');
  });
  if (tab === 'playlists') renderPlaylists();
  if (tab === 'discover') renderDiscover();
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

function resetOwnerPresentation() {
  state.backGesture?.cancel();
  state.transfer?.reset();
  state.statsRequest++; state.playlists = []; state.favorites = new Set();
  state.selectedArtist = null; state.selectedPlaylist = null; state.onlyFavorites = false; setWeekFilter(false); endSelection();
  state.artistListScrollY = 0; state.playlistListScrollY = 0;
  state.hasPlayedCurrent = false; state.resumeBucket = ''; state.queueUndo = null; state.contextOrder = null; state.previewContext = [];
  state.lyricsOpen = false; state.lyricsCache = new Map(); state.lyricsShown = null; $('lyrics-panel').replaceChildren();
  $('search').value = ''; $('artist-filter').value = ''; $('favorites-filter').setAttribute('aria-pressed', 'false');
  for (const id of ['history-list', 'mix-list', 'playlist-list', 'playlist-tracks', 'track-rankings', 'artist-rankings', 'action-content', 'action-song']) $(id).replaceChildren();
  $('total-time').textContent = '0 с'; $('stat-summary').textContent = 'Начни с любимой песни';
  $('rankings').hidden = true; $('stats-empty').hidden = false; $('notice').hidden = true;
  $('playlist-title').textContent = ''; $('detail-title').textContent = ''; $('detail-artist').textContent = '';
  state.tab = 'library';
}

async function initialize() {
  state.backGesture?.cancel();
  recordResume(true);
  state.sync?.dispose(); cancelRecognition(); state.reporter?.abandon(); state.allowAutoAdvance = false; state.finishPlayback = null; state.audio?.pause();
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
    const ownerChanged = state.userId !== null && state.userId !== String(auth.user.id);
    if (ownerChanged) {
      state.addJobs.clear(); state.visibilityJobs.clear(); state.trackErrors.clear(); state.localResume = null; state.resume = null; state.libraryChild = null; state.history = { items: [], cursor: null, loaded: false, pending: false, request: 0, error: '' }; state.mix = newMix(); state.onlyHidden = false; state.hiddenReturnFilters = null; noteMusicSelection(); state.searchResults = []; state.searchQuery = ''; state.searchRequest++; $('discover-query').value = '';
      state.detachAudio?.(); state.audio?.pause(); state.audio?.remove(); state.audio = null; state.reporter = null; state.current = null; state.preview = null; state.previewFollowsCurrent = false;
      resetOwnerPresentation();
    }
    state.userId = String(auth.user.id);
    state.searchRecents = readSearchRecents(searchStorage(), state.userId); renderSearchRecents(); renderDiscover();
    if (!await refreshLibrary() || authentication !== state.sessionGeneration) return;
    restorePreferences();
    state.localResume = readResume(searchStorage(), state.userId, state.tracks); state.resume = state.localResume;
    await connectPlayerState(authentication);
    if (authentication !== state.sessionGeneration) return;
    const [favorites, playlists] = await Promise.all([request('/api/favorites'), request('/api/playlists')]);
    if (authentication !== state.sessionGeneration || state.userId !== String(auth.user.id)) return;
    state.favorites = new Set(favorites.track_ids);
    state.playlists = playlists.playlists;
    $('sort-order').value = state.preferences.sort;
    renderPreferences();
    if (ownerChanged) { renderHistory(); renderMix(); renderPlaylists(); switchTab('library', { root: true }); }
    $('gate').hidden = true;
    renderDownloadMode();
    $('app').hidden = false;
    restoreListening();
    $('now-playing').hidden = !state.audio || !state.current;
    renderLibrary(); renderPlaybackState(); measurePlayer();
  } catch (error) {
    if (authentication !== state.sessionGeneration) return;
    authFailed(error.status === 401 ? 'Не удалось подтвердить сессию. Открой плеер заново кнопкой в боте.' : error.message);
  }
}

async function connectPlayerState(generation) {
  const owner = state.userId, csrf = state.csrf;
  const current = () => owner === state.userId && generation === state.sessionGeneration && csrf === state.csrf;
  const sync = new PreferenceSync({
    read: () => request('/api/player-state'),
    write: (payload, options) => request('/api/player-state', payload, options),
    onState: (remote, { preferences }) => {
      if (!current()) return;
      state.resume = newestResume(remote.resume, state.localResume, state.tracks); renderContinue();
      if (preferences) {
        const next = validatePreferences(remote.preferences, state.tracks);
        const changed = JSON.stringify(next) !== JSON.stringify(state.preferences);
        state.preferences = next;
        try { localStorage.setItem(preferenceKey(), JSON.stringify(state.preferences)); } catch {}
        if (changed) { state.queueUndo = null; $('sort-order').value = state.preferences.sort; renderPreferences(); refreshQueueView(); renderLibrary(); }
      }
    },
    onStatus: (status, error) => {
      if (!current()) return;
      $('sync-status').textContent = status === 'invalid' ? `Настройки не синхронизированы: ${error?.message || 'проверь очередь и подборку.'}` : { offline: 'Нет связи с сервером, настройки сохранятся позже', conflict: 'Настройки изменились на другом устройстве' }[status] || '';
    },
    onConflict: conflict => { if (current()) $('sync-conflict').hidden = !conflict; },
    onChange: metadata => { if (current()) { try { localStorage.setItem(`musica.player.sync.v1.${owner}`, JSON.stringify(metadata)); } catch {} } },
  });
  state.sync = sync;
  let legacy = false; try { legacy = localStorage.getItem(preferenceKey()) !== null; } catch {}
  let metadata = null; try { metadata = JSON.parse(localStorage.getItem(`musica.player.sync.v1.${owner}`)); } catch {}
  if (state.preferences.queue.length > PREFERENCE_LIMIT) metadata = { ...metadata, dirty: true };
  await sync.connect(state.preferences, legacy, metadata);
}

function recordResume(force = false, completed = false, activity = false) {
  if (!state.hasPlayedCurrent || !state.current || !state.audio || !state.userId) return;
  const position = playbackPosition() || state.mediaLastPosition || 0;
  const duration = Number.isFinite(state.audio.duration) && state.audio.duration > 0 ? state.audio.duration : state.current.duration_seconds || null;
  const previous = state.localResume;
  const ended = completed || state.audio.ended === true;
  const changed = !previous || previous.track_id !== state.current.id || previous.position !== position || Boolean(previous.completed) !== ended;
  const updatedAt = activity || changed ? new Date().toISOString() : previous.updated_at;
  const value = { track_id: state.current.id, position, duration, completed: ended, updated_at: updatedAt };
  state.localResume = value;
  const bucket = `${value.track_id}:${Math.floor(position / 5)}:${completed}`;
  if (force || bucket !== state.resumeBucket) { state.resumeBucket = bucket; writeResume(searchStorage(), state.userId, value); }
  state.resume = ownedResume(value, state.tracks);
}

function renderContinue() {
  const resume = ownedResume(state.resume, state.tracks);
  $('continue-listening').hidden = !resume || Boolean(state.audio && !state.audio.ended);
  if (!resume) return;
  const track = state.tracks.find(track => track.id === resume.track_id);
  decorateTrackArt($('continue-art'), track);
  $('continue-title').textContent = track.title; $('continue-artist').textContent = track.performer || track.artist;
  $('continue-position').textContent = `${clock(resume.position)}${resume.duration ? ` / ${clock(resume.duration)}` : ''}`;
}

function continueListening() {
  const resume = ownedResume(state.resume, state.tracks); if (!resume) return;
  const track = state.tracks.find(track => track.id === resume.track_id); noteMusicSelection();
  const fromQueue = state.preferences.contextTrack !== track.id;
  playTrack(track, fromQueue, null, resume.position);
}

// A reopened player shows the interrupted song paused where it stopped.
function restoreListening() {
  const resume = ownedResume(state.resume, state.tracks); if (!resume || state.audio) return;
  const track = state.tracks.find(track => track.id === resume.track_id);
  playTrack({ ...track, duration_seconds: track.duration_seconds || resume.duration }, state.preferences.contextTrack !== track.id, null, resume.position, { autoplay: false });
}

function renderTrackFailure() {
  for (const row of document.querySelectorAll('.track-row')) {
    const failure = state.trackErrors.get(row.dataset.trackId);
    if (!failure && !row.dataset.failure) continue;
    let reason = row.querySelector('.track-failure'), retry = row.querySelector('.track-retry-label');
    if (!failure) { reason?.remove(); retry?.remove(); delete row.dataset.failure; continue; }
    row.dataset.failure = 'true';
    const copy = row.querySelector('.track-copy');
    if (!reason) { reason = textElement('span', 'track-failure', ''); copy?.append(reason); }
    reason.textContent = failure.message;
    if (!retry) copy?.append(textElement('span', 'discovery-play-label track-retry-label', 'Повторить'));
  }
  for (const prefix of ['player', 'full']) {
    const track = prefix === 'full' ? state.preview : state.current;
    const failure = track && state.trackErrors.get(track.id);
    $(`${prefix}-error`).hidden = !failure;
    $(`${prefix}-error-message`).textContent = failure?.message || '';
  }
  measurePlayer();
}

function failTrack(track, error) {
  const existing = state.trackErrors.get(track.id);
  if (existing?.generation === state.generation && existing.kind !== 'policy') return;
  const reason = track.supported === false ? { kind: 'unsupported', message: track.reason || 'Этот файл пока недоступен в плеере.' } : playbackFailure(error);
  const failure = { ...reason, position: Math.max(0, Number(state.audio?.currentTime) || 0, state.mediaLastPosition || 0), fromQueue: state.currentFromQueue, generation: state.generation };
  state.trackErrors.set(track.id, failure); setPlayerStatus(reason.kind === 'policy' ? 'Нажми ▶' : 'Ошибка аудио');
  renderTrackFailure(); recordResume(true);
  if (reason.kind === 'media') diagnoseTrack(track, failure);
}

async function diagnoseTrack(track, failure) {
  const owner = state.userId, session = state.sessionGeneration, csrf = state.csrf;
  try { await request(`/api/media/${encodeURIComponent(track.id)}`, undefined, { method: 'HEAD' }); }
  catch (error) {
    if (state.userId !== owner || state.sessionGeneration !== session || state.csrf !== csrf || state.trackErrors.get(track.id) !== failure) return;
    const reasons = { 404: 'Эта песня больше недоступна. Выбери другую.', 413: 'Файл больше лимита Telegram 20 МБ. Выбери другую версию песни.', 422: 'Telegram не отдаёт этот MP3: файл пустой или больше лимита 20 МБ. Выбери другую версию песни.', 403: 'Нет доступа к этому аудио.', 502: 'Telegram временно не отдаёт файл. Попробуй ещё раз.', 503: 'Сервис временно недоступен. Попробуй ещё раз.' };
    if (reasons[error.status]) failure.message = reasons[error.status];
    renderTrackFailure();
  }
}

function retryTrack(track = state.current) {
  if (!track) return;
  noteMusicSelection();
  if (track.supported === false) { notice(track.reason || 'Этот файл недоступен в плеере.'); return; }
  const failure = state.trackErrors.get(track.id);
  if (failure?.kind === 'policy' && state.current?.id === track.id && state.audio && !state.audio.error && !state.reporter?.disabled) { state.trackErrors.delete(track.id); togglePlay(); renderTrackFailure(); return; }
  const position = state.current?.id === track.id ? failure?.position ?? playbackPosition() : failure?.position || 0;
  const fromQueue = state.current?.id === track.id ? state.currentFromQueue : false;
  playTrack(track, fromQueue, null, position);
}

function cleanupQueueDrag() {
  for (const cleanup of state.queueDragCleanups || []) cleanup();
  state.queueDragCleanups = [];
}

function clearUpcoming() {
  const undo = { queue: [...state.preferences.queue], context: [...state.preferences.context], contextTrack: state.preferences.contextTrack, repeat: state.preferences.repeat, owner: state.userId, generation: state.sessionGeneration, revision: state.queueRevision + 1 };
  state.preferences = { ...state.preferences, queue: [], context: [], contextTrack: null, repeat: 'off' }; state.queueUndo = undo;
  savePreferences(); renderPreferences(); refreshQueueView();
}

function restoreUpcoming(undo) {
  if (state.queueUndo !== undo || undo.owner !== state.userId || undo.generation !== state.sessionGeneration || undo.revision !== state.queueRevision) return;
  state.preferences = validatePreferences({ ...state.preferences, queue: undo.queue, context: undo.context, contextTrack: undo.contextTrack, repeat: undo.repeat }, state.tracks);
  state.queueUndo = null; savePreferences(); renderPreferences(); refreshQueueView();
}

function preferenceKey() { return `musica.player.v2.${state.userId}`; }

function savePreferences() {
  if (!state.userId) return;
  try { localStorage.setItem(preferenceKey(), JSON.stringify(state.preferences)); } catch {}
  state.sync?.edit(state.preferences);
}

function restorePreferences() {
  let value;
  try { value = JSON.parse(localStorage.getItem(preferenceKey())); } catch {}
  state.preferences = validatePreferences(value, state.tracks);
  if (state.preferences.queue.length > PREFERENCE_LIMIT) notice(`В сохранённой очереди больше ${PREFERENCE_LIMIT} песен. Записи сохранены здесь: убери лишние, чтобы синхронизировать очередь.`);
  refreshQueueView();
}

function setContext(ids, applyShuffle = false, current = null) {
  state.queueUndo = null;
  const original = ids;
  if (applyShuffle && state.preferences.shuffle) ids = shuffledQueue(withoutCompilations(ids, current), current);
  state.preferences = validatePreferences({ ...state.preferences, context: ids, contextTrack: current }, state.tracks);
  rememberContextOrder(original);
  savePreferences();
  refreshQueueView();
}

// Shuffle skips long compilations unless they are chosen by hand or put in a playlist.
function withoutCompilations(ids, current) {
  const skipped = new Set(state.tracks.filter(track => track.compilation && track.id !== current).map(track => track.id));
  if (!skipped.size || state.playlists?.some(playlist => ids.every(id => playlist.track_ids.includes(id)))) return ids;
  const songs = ids.filter(id => !skipped.has(id));
  return songs.length ? songs : ids;
}

function contextOrderKey() { return `musica.order.v1.${state.userId}`; }

// The order before shuffling stays on this device; synced preferences hold only the playing order.
function rememberContextOrder(ids) {
  state.contextOrder = { ids: [...new Set(ids)], context: state.preferences.context };
  try { localStorage.setItem(contextOrderKey(), JSON.stringify(state.contextOrder)); } catch {}
}

function originalContextOrder() {
  let saved = state.contextOrder;
  if (!saved) { try { saved = JSON.parse(localStorage.getItem(contextOrderKey())); } catch {} }
  const context = state.preferences.context, playing = new Set(context);
  if (!Array.isArray(saved?.ids) || !Array.isArray(saved.context)) return context;
  const playable = new Set(state.tracks.filter(track => track.supported !== false).map(track => track.id));
  const started = saved.context.filter(id => playable.has(id));
  // The full collection may exceed the limit; bring it back only if exactly its songs are playing.
  if (started.length === playing.size && started.every(id => playing.has(id))) return saved.ids.filter(id => playable.has(id));
  const known = saved.ids.filter(id => playing.has(id));
  return known.length === playing.size ? known : context;
}

function setManualQueue(ids) {
  if (ids.length > PREFERENCE_LIMIT && ids.length >= state.preferences.queue.length) { notice(`В очереди уже ${PREFERENCE_LIMIT} песен. Убери лишние записи, чтобы добавить новую.`); return false; }
  state.queueUndo = null;
  state.preferences = validatePreferences({ ...state.preferences, queue: ids }, state.tracks);
  savePreferences();
  refreshQueueView();
}

function removeUpcoming(item, at) {
  const { queue, context, contextTrack, repeat, shuffle } = state.preferences;
  const undo = { queue, context, contextTrack, repeat, at, owner: state.userId, generation: state.sessionGeneration, revision: state.queueRevision + 1 };
  state.preferences = { ...state.preferences, ...(item.index !== null
    ? { queue: queue.filter((_, index) => index !== item.index) } : { context: context.filter(id => id !== item.id) }) };
  if (item.index === null && !shuffle) rememberContextOrder(state.preferences.context);
  state.queueUndo = undo; savePreferences(); refreshQueueView();
}

function reorderContext(from, to) {
  state.queueUndo = null;
  const context = moveUpcoming(state.preferences, state.current?.id, from, to);
  state.preferences = validatePreferences({ ...state.preferences, context }, state.tracks);
  // With shuffle on, turning it off still brings back the order of the collection.
  if (!state.preferences.shuffle) rememberContextOrder(context);
  savePreferences(); refreshQueueView();
}

function renderPreferences() {
  $('shuffle').setAttribute('aria-pressed', String(state.preferences.shuffle));
  $('collection-shuffle').setAttribute('aria-pressed', String(state.preferences.shuffle));
  const repeat = state.preferences.repeat;
  $('repeat').replaceChildren(icon(repeat === 'one' ? 'repeat-one' : 'repeat'));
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
  const sanitized = validatePreferences(state.preferences, state.tracks);
  const changed = JSON.stringify(sanitized) !== JSON.stringify(state.preferences);
  state.preferences = sanitized;
  // Bootstrap reads occur before restoring owner-local preferences and connecting sync.
  if (changed && state.sync && !state.sync.disposed) savePreferences();
  refreshQueueView();
  renderLibrary();
  renderPlaylists();
  return true;
}

function actionButton(label, operation, className = 'menu-action', iconName = null) {
  const button = textElement('button', className, label);
  button.type = 'button';
  if (iconName) { button.classList.add('menu-row'); button.prepend(icon(iconName)); }
  button.addEventListener('click', async () => {
    button.disabled = true;
    const content = [...button.childNodes]; button.textContent = 'Подожди…';
    try { await operation(); }
    catch (error) { actionError(error.message); }
    finally { button.disabled = false; button.replaceChildren(...content); }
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
  state.backGesture?.cancel();
  cleanupQueueDrag(); if (state.actionView === 'recognition') cancelRecognition();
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
  content.append(actionButton(state.favorites.has(track.id) ? 'Убрать из избранного' : 'Добавить в избранное', async () => {
    const result = await request('/api/favorites', { track_id: track.id, favorite: !state.favorites.has(track.id) });
    state.favorites = new Set(result.track_ids);
    renderLibrary(); renderPlaylists(); updateTrackDetails(); openTrackActions(track, playlistId, queue);
  }, 'menu-action', 'heart'));
  if (track.supported !== false) content.append(actionButton('Играть следующей', () => {
    noteMusicSelection(); setManualQueue([track.id, ...state.preferences.queue]); openQueue();
  }, 'menu-action', 'next'));
  if (track.supported !== false) content.append(actionButton('Добавить в очередь', () => {
    noteMusicSelection();
    setManualQueue([...state.preferences.queue, track.id]);
    openQueue();
  }, 'menu-action', 'list'));
  content.append(actionButton('Добавить в плейлист', () => choosePlaylist(track), 'menu-action', 'plus'));
  content.append(actionButton('Открыть плеер', () => { closeSheet($('action-dialog'), { immediate: true }); openFullPlayer(track, queue); }, 'menu-action', 'play'));
  if (playlistId) content.append(actionButton('Убрать из этого плейлиста', async () => {
    const playlist = state.playlists.find(item => item.id === playlistId);
    if (!playlist) return;
    await updatePlaylist(playlist, { track_ids: playlist.track_ids.filter(id => id !== track.id) });
    closeSheet($('action-dialog')); renderPlaylists();
  }, 'menu-action', 'close'));
  if (state.current?.id === track.id) content.append(actionButton(`Таймер сна${state.sleep ? ` · ${state.sleep.label}` : ''}`, openSleepTimer, 'menu-action', 'moon'));
  const owned = state.tracks?.find(item => item.id === track.id) || track;
  const visibility = state.visibilityJobs?.get(track.id);
  const visibilityButton = actionButton(visibility?.pending ? 'Сохраняем…' : owned.hidden ? 'Вернуть в библиотеку' : 'Скрыть песню', () => setTrackVisibility(owned, !owned.hidden), 'menu-action', 'hide');
  visibilityButton.disabled = Boolean(visibility?.pending);
  content.append(visibilityButton);
  content.append(actionButton('Удалить песню', () => confirmDelete([owned]), 'menu-action danger', 'trash'));
  if (visibility?.error) content.append(textElement('p', 'action-error', visibility.error));
}

function openSleepTimer() {
  const content = openActions('Таймер сна');
  content.append(textElement('p', 'secondary', state.sleep ? `Музыка играет ${state.sleep.label}.` : 'Когда остановить музыку?'));
  const choose = minutes => () => {
    startSleep(minutes); closeSheet($('action-dialog'));
    if (!$('track-details').open) notice(`Музыка играет ${state.sleep.label}`, true);
  };
  content.append(actionButton('После этой песни', choose(null)));
  for (const minutes of [15, 30, 60]) content.append(actionButton(`Через ${minutes} минут`, choose(minutes)));
  if (state.sleep) content.append(actionButton('Выключить таймер', () => { cancelSleep(); closeSheet($('action-dialog')); }, 'menu-action', 'close'));
}

function choosePlaylist(chosen) {
  const tracks = [].concat(chosen), ids = tracks.map(track => track.id), many = Array.isArray(chosen);
  const content = openActions('Добавить в плейлист');
  content.append(textElement('p', 'secondary', many ? `${ids.length} ${plural(ids.length, ['песня', 'песни', 'песен'])}` : chosen.title));
  if (!state.playlists.length) content.append(textElement('p', 'secondary', many ? 'Плейлистов пока нет. Создай первый.' : 'Создай первый плейлист для этой песни.'));
  for (const playlist of state.playlists) {
    const present = ids.every(id => playlist.track_ids.includes(id));
    const button = actionButton(`${playlist.name}${present ? ' · уже добавлено' : ''}`, async () => {
      await updatePlaylist(playlist, { track_ids: [...new Set([...playlist.track_ids, ...ids])] });
      if (many) { closeSheet($('action-dialog')); endSelection(); notice(`Добавлено в «${playlist.name}»`, true); } else choosePlaylist(chosen);
      renderPlaylists();
    }, 'menu-action', 'list');
    button.disabled = present;
    content.append(button);
  }
  content.append(actionButton('Новый плейлист', () => playlistNameForm(null, ids), 'menu-action', 'plus'));
}

function addPlaylistHandle(row, track, index, playlist) {
  const handle = textElement('button', 'icon-button queue-drag-handle', ''); handle.append(icon('grip')); handle.type = 'button';
  handle.setAttribute('aria-label', `Перетащить: ${track.title}`);
  row.classList.add('playlist-row'); row.append(handle);
  const rows = () => [...$('playlist-tracks').querySelectorAll('.playlist-row')];
  (state.playlistDragCleanups ||= []).push(bindQueueDrag(handle, { index,
    isCurrent: () => state.tab === 'playlists' && state.selectedPlaylist === playlist.id && !state.playlistSaving,
    getTargets: () => rows().map((element, position) => ({ index: position, element })),
    onMove: target => movePlaylistTrack(playlist.id, track.id, rows()[target].dataset.trackId, target > index),
    bottomInset: () => parseFloat(document.documentElement.style.getPropertyValue('--player-height')) || 0,
  }));
}

async function movePlaylistTrack(playlistId, id, targetId, after) {
  const playlist = state.playlists.find(item => item.id === playlistId);
  if (!playlist || id === targetId || state.playlistSaving) return;
  const owner = state.userId, generation = state.sessionGeneration;
  const ids = playlist.track_ids.filter(item => item !== id);
  ids.splice(ids.indexOf(targetId) + Number(after), 0, id);
  const show = track_ids => { state.playlists = state.playlists.map(item => item.id === playlistId ? { ...item, track_ids } : item); renderPlaylists(); };
  state.playlistSaving = true; show(ids);
  try { await updatePlaylist(playlist, { track_ids: ids }); }
  catch (error) { if (state.userId === owner && state.sessionGeneration === generation) { show(playlist.track_ids); notice(`Порядок не сохранился. ${error.message}`); } }
  finally { state.playlistSaving = false; }
}

async function updatePlaylist(playlist, changes) {
  const result = await request(`/api/playlists/${encodeURIComponent(playlist.id)}`, changes);
  state.playlists = state.playlists.map(item => item.id === playlist.id ? result.playlist : item);
  return result.playlist;
}

function playlistNameForm(playlist = null, ids = null) {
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
      if (ids) await updatePlaylist(result, { track_ids: [...result.track_ids, ...ids] });
      closeSheet($('action-dialog')); switchTab('playlists');
    } catch (error) { actionError(error.message); }
    finally { submit.disabled = false; submit.textContent = 'Сохранить'; }
  });
  // Let the user focus the field; opening a dialog must not summon or move the keyboard.
}

function favoriteIds() {
  return state.tracks.filter(track => state.favorites.has(track.id) && !track.hidden && !track.duplicate_of)
    .sort((a, b) => (Date.parse(b.added_at) || 0) - (Date.parse(a.added_at) || 0)).slice(0, 500).map(track => track.id);
}

async function createFavoritesPlaylist() {
  const owner = state.userId, generation = state.sessionGeneration, ids = favoriteIds();
  const { playlist } = await request('/api/playlists', { name: 'Избранное' });
  if (state.userId !== owner || state.sessionGeneration !== generation) return;
  state.playlists.push(playlist);
  try { await updatePlaylist(playlist, { track_ids: ids }); }
  finally { if (state.userId === owner && state.sessionGeneration === generation) renderPlaylists(); }
}

function renderPlaylists() {
  while (state.playlistDragCleanups?.length) state.playlistDragCleanups.pop()();
  const fragment = document.createDocumentFragment();
  if (!state.playlists.length) fragment.append(textElement('p', 'section-description', 'Пока нет плейлистов. Создай подборку для дороги, отдыха или тренировок.'));
  const favorites = favoriteIds();
  if (!state.playlists.length && favorites.length) fragment.append(actionButton(`Создать из избранного: ${favorites.length} ${plural(favorites.length, ['песня', 'песни', 'песен'])}`, createFavoritesPlaylist, 'chip'));
  for (const playlist of state.playlists) {
    const button = document.createElement('button'); button.className = 'playlist-card';
    button.classList.toggle('selected', playlist.id === state.selectedPlaylist);
    button.setAttribute('aria-pressed', String(playlist.id === state.selectedPlaylist));
    const first = state.tracks.find(track => track.id === playlist.track_ids[0]);
    const art = first ? textElement('span', 'track-art', '') : icon('list');
    if (first) { art.setAttribute('aria-hidden', 'true'); decorateTrackArt(art, first); }
    button.append(art, textElement('strong', '', playlist.name), textElement('span', 'secondary', `${playlist.track_ids.length} ${plural(playlist.track_ids.length, ['песня', 'песни', 'песен'])}`));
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
  $('playlist-tracks').replaceChildren(...tracks.map((track, index) => {
    const row = trackRow(track, tracks, playlist.id);
    if (tracks.length > 1) addPlaylistHandle(row, track, index, playlist);
    return row;
  }));
  if (!tracks.length) $('playlist-tracks').append(textElement('p', 'section-description', 'Добавляй песни через меню ··· в библиотеке.'));
}

function openQueue() {
  openActions('Очередь воспроизведения');
  state.queueLimit = 100;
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
  cleanupQueueDrag();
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
  if (state.preferences.queue.length >= PREFERENCE_LIMIT) content.append(textElement('p', 'section-description', state.preferences.queue.length > PREFERENCE_LIMIT ? `В очереди ${state.preferences.queue.length} песен. Записи сохранены здесь. Убери лишние, чтобы осталось не больше ${PREFERENCE_LIMIT} для синхронизации.` : `Очередь заполнена: ${PREFERENCE_LIMIT} песен. Убери одну, чтобы добавить новую.`));
  if (state.preferences.queue.length || state.preferences.context.length || (state.current && state.preferences.repeat === 'one')) content.append(actionButton('Очистить очередь', clearUpcoming, 'chip'));
  const undo = state.queueUndo;
  if (undo && undo.revision === state.queueRevision && undo.owner === state.userId && undo.generation === state.sessionGeneration && undo.at === undefined) content.append(actionButton('Отменить очистку', () => restoreUpcoming(undo), 'chip'));
  if (state.preferences.repeat !== 'off') content.append(textElement('p', 'queue-repeat', state.preferences.repeat === 'one' ? 'Повтор песни' : 'Повтор подборки'));
  const tracksById = new Map(state.tracks.map(track => [track.id, track]));
  const upcoming = upcomingPlayback(state.preferences, state.current?.id).filter(item => tracksById.has(item.id));
  const undoAt = undo && undo.revision === state.queueRevision && undo.owner === state.userId && undo.generation === state.sessionGeneration ? undo.at : undefined;
  const undoButton = () => actionButton('Вернуть песню', () => restoreUpcoming(undo), 'chip queue-undo');
  state.queueRows = upcoming;
  const anchor = state.preferences.contextTrack || state.current?.id;
  let contextIndex = 0;
  if (!upcoming.length) content.append(textElement('p', 'section-description', 'Следующих песен пока нет. Добавь песню через ···.'));
  // Hundreds of rows would freeze the phone at every song change.
  for (const [position, item] of upcoming.slice(0, state.queueLimit).entries()) {
    if (position === undoAt) content.append(undoButton());
    const track = tracksById.get(item.id);
    const entry = textElement('div', `queue-entry queue-song${item.index !== null ? ' queue-item' : ''}`, '');
    if (item.index !== null) entry.dataset.queueIndex = String(item.index);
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
      for (const [label, delta] of [['Выше', -1], ['Ниже', 1]]) {
        const button = queueAction(label, item.index, track, delta < 0 ? 'up' : 'down', () => {
          const ids = [...state.preferences.queue];
          [ids[item.index], ids[item.index + delta]] = [ids[item.index + delta], ids[item.index]];
          setManualQueue(ids);
        }, 'chip');
        button.disabled = item.index + delta < 0 || item.index + delta >= state.preferences.queue.length;
        controls.append(button);
      }
      controls.append(queueAction('Убрать', item.index, track, 'remove', () => { setManualQueue(state.preferences.queue.filter((_, position) => position !== item.index)); }, 'chip'));
      const handle = textElement('button', 'icon-button queue-drag-handle', ''); handle.append(icon('grip')); handle.type = 'button'; handle.setAttribute('aria-label', `Перетащить: ${track.title}`);
      controls.prepend(handle);
      const request = { revision: state.queueRevision, index: item.index, id: track.id };
      state.queueDragCleanups.push(bindQueueDrag(handle, { index: item.index,
        isCurrent: () => state.actionView === 'queue' && $('action-dialog').open && !$('action-dialog').classList.contains('sheet-closing') && queueRequestIsCurrent(state.preferences, request, state.queueRevision),
        getTargets: () => [...$('action-content').querySelectorAll('.queue-item')].map(element => ({ index: Number(element.dataset.queueIndex), element })),
        onMove: target => { const ids = [...state.preferences.queue]; const [id] = ids.splice(item.index, 1); ids.splice(target, 0, id); setManualQueue(ids); },
      }));
      entry.append(controls);
    } else {
      const index = contextIndex++;
      // Repeating returns to the playing song last, so it has no place to move to.
      if (!item.repeat && item.id !== anchor) {
        entry.classList.add('queue-context-item'); entry.dataset.queueIndex = String(index);
        const handle = textElement('button', 'icon-button queue-drag-handle', ''); handle.append(icon('grip')); handle.type = 'button'; handle.setAttribute('aria-label', `Перетащить: ${track.title}`);
        entry.append(handle);
        state.queueDragCleanups.push(bindQueueDrag(handle, { index,
          isCurrent: () => state.actionView === 'queue' && $('action-dialog').open && !$('action-dialog').classList.contains('sheet-closing') && revision === state.queueRevision,
          getTargets: () => [...$('action-content').querySelectorAll('.queue-context-item')].map(element => ({ index: Number(element.dataset.queueIndex), element })),
          onMove: target => reorderContext(index, target),
        }));
      }
    }
    entry.dataset.position = String(position);
    content.append(entry);
  }
  if (undoAt !== undefined && undoAt >= Math.min(upcoming.length, state.queueLimit)) content.append(undoButton());
  if (upcoming.length > state.queueLimit) content.append(actionButton(`Показать ещё · ${upcoming.length - state.queueLimit}`, () => { state.queueLimit += 100; renderQueue(); }, 'chip queue-more'));
  previous.replaceChildren(content);
  $('action-body').scrollTop = scrollTop;
  if (hadFocus) {
    const matches = focus ? [...previous.querySelectorAll('[data-queue-action]')].filter(button => button.dataset.queueId === focus.id && button.dataset.queueAction === focus.action) : [];
    // A unique surviving request can keep focus. Duplicate instances are not
    // guessed after consumption; the dialog remains focused without scrolling.
    (oldMatches === 1 && matches.length === 1 ? matches[0] : $('action-dialog')).focus({ preventScroll: true });
  }

}

function openLibraryChild(kind) {
  if (state.onlyHidden) leaveHiddenLibrary();
  state.selectedArtist = null; state.libraryChild = kind; switchTab('library');
  if (kind === 'history') { renderHistory(); if (!state.history.loaded) loadHistory(); }
  if (kind === 'stats') loadStats();
  if (kind === 'mix') { renderMix(); if (!state.mix.ids.length) loadMix(); }
}

// A forgotten song stops being forgotten once it is played, so that list is always built again.
function openMix(kind) {
  if (state.mix.kind !== kind || kind === 'forgotten') state.mix = newMix(kind);
  openLibraryChild('mix');
}

function historyDate(value) {
  const date = new Date(value); if (!Number.isFinite(date.getTime())) return 'Дата неизвестна';
  const today = new Date(), yesterday = new Date(); yesterday.setDate(yesterday.getDate() - 1);
  if (date.toDateString() === today.toDateString()) return 'Сегодня';
  if (date.toDateString() === yesterday.toDateString()) return 'Вчера';
  return date.toLocaleDateString('ru', { day: 'numeric', month: 'long', year: 'numeric' });
}

// Starting one song several times in a row is a single line with the whole listening time.
function mergedHistory(items) {
  const merged = [];
  for (const item of items) {
    const last = merged.at(-1);
    if (last && last.track_id === item.track_id && historyDate(last.started_at) === historyDate(item.started_at)) last.seconds = (last.seconds || 0) + (item.seconds || 0);
    else merged.push({ ...item });
  }
  return merged;
}

function renderHistory() {
  const fragment = document.createDocumentFragment(); let group = null;
  for (const item of mergedHistory(state.history.items)) {
    const day = historyDate(item.started_at);
    if (day !== group) { fragment.append(textElement('h2', 'search-section-title', day)); group = day; }
    const track = state.tracks.find(track => track.id === item.track_id);
    const available = item.available !== false && track && track.supported !== false;
    const row = available ? trackRow(track, [track], null, true) : textElement('article', 'history-unavailable', `${item.title} — ${item.artist} · Больше недоступна`);
    const date = new Date(item.started_at);
    const time = Number.isFinite(date.getTime()) ? date.toLocaleTimeString('ru', { hour: '2-digit', minute: '2-digit' }) : '';
    row.append(textElement('span', 'history-meta', `${time}${item.seconds > 0 ? ` · прослушано ${clock(item.seconds)}` : ''}${item.hidden ? ' · скрытая песня' : ''}`));
    fragment.append(row);
  }
  $('history-list').replaceChildren(fragment);
  $('history-status').textContent = state.history.error || (state.history.pending ? 'Загружаем историю…' : !state.history.items.length ? 'Здесь появятся песни, которые ты включишь в плеере.' : '');
  $('history-more').hidden = !state.history.cursor && !state.history.error;
  $('history-more').disabled = state.history.pending;
  $('history-more').textContent = state.history.error ? 'Повторить' : 'Показать ещё';
  $('history-refresh').disabled = state.history.pending;
}

async function loadHistory(reset = false) {
  const history = state.history; if (history.pending) return;
  const owner = state.userId, generation = state.sessionGeneration, requestId = ++history.request;
  if (reset) { history.items = []; history.cursor = null; history.loaded = false; }
  const cursor = history.cursor; history.pending = true; history.error = ''; renderHistory();
  try {
    const data = await request(`/api/history?limit=20${cursor ? `&before=${encodeURIComponent(cursor)}` : ''}`);
    if (state.userId !== owner || state.sessionGeneration !== generation || state.history !== history || history.request !== requestId) return;
    const known = new Set(history.items.map(item => item.id));
    for (const item of Array.isArray(data.items) ? data.items : []) if (typeof item.id === 'string' && !known.has(item.id)) { known.add(item.id); history.items.push(item); }
    history.cursor = typeof data.next_cursor === 'string' ? data.next_cursor : null; history.loaded = true;
  } catch (error) { if (state.userId === owner && state.sessionGeneration === generation && state.history === history) history.error = error.message; }
  finally { history.pending = false; if (state.userId === owner && state.sessionGeneration === generation && state.history === history) renderHistory(); }
}

function newMix(kind = 'mix') { return { kind, ids: [], seed: '', pending: false, request: 0, error: '' }; }
function mixSeed() { return globalThis.crypto?.randomUUID?.() || `${Date.now()}-${Math.random().toString(36).slice(2)}`; }

function renderMix() {
  const forgotten = state.mix.kind === 'forgotten';
  $('mix-title').textContent = forgotten ? 'Давно не слушал' : 'Мой микс'; $('mix-play-label').textContent = forgotten ? 'Играть подборку' : 'Играть микс';
  const tracks = state.mix.ids.map(id => state.tracks.find(track => track.id === id && !track.hidden && track.supported !== false)).filter(Boolean);
  $('mix-list').replaceChildren(...tracks.map(track => trackRow(track, tracks, null, true)));
  $('mix-count').textContent = `${tracks.length} ${plural(tracks.length, ['песня', 'песни', 'песен'])}`;
  const text = forgotten ? ['Собираем подборку…', state.tracks.length ? 'Таких песен сейчас нет.' : 'Добавь музыку в библиотеку, и здесь появится подборка.', 'Не звучали больше месяца или ни разу.']
    : ['Собираем микс…', 'Добавь музыку в библиотеку, и здесь появится твой микс.', 'Любимое и недавние находки из твоей библиотеки.'];
  $('mix-status').textContent = state.mix.error || text[state.mix.pending ? 0 : !tracks.length ? 1 : 2];
  $('mix-play').disabled = !tracks.length; $('mix-refresh').disabled = state.mix.pending;
}

async function loadMix(refresh = false) {
  const mix = state.mix; if (mix.pending) return;
  const seedKey = `musica.${mix.kind}.v1.${state.userId}`;
  if (refresh || !mix.seed) {
    try { mix.seed = !refresh && searchStorage()?.getItem(seedKey) || mixSeed(); } catch { mix.seed = mixSeed(); }
    if (typeof mix.seed !== 'string' || !mix.seed.length || mix.seed.length > 64) mix.seed = mixSeed();
    try { searchStorage()?.setItem(seedKey, mix.seed); } catch {}
  }
  const owner = state.userId, generation = state.sessionGeneration, requestId = ++mix.request;
  mix.pending = true; mix.error = ''; renderMix();
  try {
    const data = await request(`/api/mix?seed=${encodeURIComponent(mix.seed)}&limit=30${mix.kind === 'forgotten' ? '&kind=forgotten' : ''}`);
    if (state.userId !== owner || state.sessionGeneration !== generation || state.mix !== mix || mix.request !== requestId) return;
    mix.ids = [...new Set(Array.isArray(data.track_ids) ? data.track_ids : [])].filter(id => state.tracks.some(track => track.id === id && !track.hidden && track.supported !== false));
  } catch (error) { if (state.userId === owner && state.sessionGeneration === generation && state.mix === mix) mix.error = error.message; }
  finally { mix.pending = false; if (state.userId === owner && state.sessionGeneration === generation && state.mix === mix) renderMix(); }
}

function cancelRecognition() {
  state.recognitionEpoch++; state.recognitionRequest = (state.recognitionRequest || 0) + 1;
  state.recognition?.cancel(); state.recognition = null; state.recognitionIdentity = null; state.recognitionAbort?.abort(); state.recognitionAbort = null;
}

function openRecognition() {
  const content = openActions('Что играет рядом?'); state.actionView = 'recognition';
  const epoch = ++state.recognitionEpoch;
  const identity = { owner: state.userId, generation: state.sessionGeneration, csrf: state.csrf }; state.recognitionIdentity = identity;
  const valid = () => state.recognitionEpoch === epoch && state.userId === identity.owner && state.sessionGeneration === identity.generation && state.csrf === identity.csrf;
  content.append(textElement('p', 'section-description', 'Запишем до 12 секунд и отправим звук в Shazam.'));
  const status = textElement('p', 'recognition-status', ''); status.id = 'recognition-status'; status.setAttribute('role', 'status');
  const controls = textElement('div', 'recognition-controls', '');
  const record = textElement('button', 'primary-button', 'Записать 12 секунд'); record.type = 'button'; record.id = 'recognition-record';
  const stop = textElement('button', 'chip', 'Распознать сейчас'); stop.type = 'button'; stop.id = 'recognition-stop'; stop.hidden = true;
  const cancel = textElement('button', 'chip', 'Отмена'); cancel.type = 'button'; cancel.addEventListener('click', () => closeSheet($('action-dialog')));
  const fileLabel = textElement('label', 'chip file-button', 'Выбрать аудиофайл');
  const file = document.createElement('input'); file.type = 'file'; file.accept = 'audio/*,video/mp4,video/webm'; file.id = 'recognition-file'; file.className = 'sr-only'; fileLabel.append(file);
  const result = textElement('div', 'recognition-result', ''); result.id = 'recognition-result';
  controls.append(record, stop, cancel); content.append(status, controls, fileLabel, textElement('p', 'secondary', 'Файл до 15 секунд и 5 МБ'), result);
  const recorder = new RecognitionRecorder({
    onStatus: (kind, message) => {
      if (!valid() || state.recognition !== recorder) return;
      status.textContent = message; stop.hidden = kind !== 'recording'; record.disabled = kind === 'permission' || kind === 'recording'; file.disabled = record.disabled;
    },
    onClip: blob => uploadRecognition(blob, epoch, identity),
  });
  state.recognition = recorder;
  record.addEventListener('click', () => {
    if (!valid()) return;
    noteMusicSelection(); if (state.audio && !state.audio.paused) state.audio.pause();
    state.recognitionAbort?.abort(); state.recognitionRequest = (state.recognitionRequest || 0) + 1; result.replaceChildren(); recorder.start();
  });
  stop.addEventListener('click', () => recorder.stop());
  file.addEventListener('change', () => { const clip = file.files?.[0]; file.value = ''; if (clip && valid()) { noteMusicSelection(); recorder.cancel(); uploadRecognition(clip, epoch, identity); } });
}

async function uploadRecognition(blob, epoch, identity = state.recognitionIdentity) {
  if (epoch !== state.recognitionEpoch || state.actionView !== 'recognition' || !identity || identity.owner !== state.userId || identity.generation !== state.sessionGeneration || identity.csrf !== state.csrf) return;
  const status = $('recognition-status'), result = $('recognition-result');
  if (!blob.size || blob.size > 5 * 1024 * 1024) { status.textContent = 'Выбери фрагмент до 5 МБ.'; return; }
  const owner = state.userId, generation = state.sessionGeneration, requestId = state.recognitionRequest = (state.recognitionRequest || 0) + 1;
  state.recognitionAbort?.abort(); const controller = new AbortController(); state.recognitionAbort = controller;
  const current = () => state.userId === owner && state.sessionGeneration === generation && state.recognitionEpoch === epoch && state.recognitionRequest === requestId && state.actionView === 'recognition' && $('action-dialog').open;
  status.textContent = 'Распознаём фрагмент…'; result.replaceChildren();
  const form = new FormData();
  const extension = blob.type.includes('mp4') ? 'm4a' : blob.type.includes('ogg') ? 'ogg' : 'webm';
  form.append('audio', blob, blob.name || `recording.${extension}`);
  try {
    const data = await request('/api/recognize', form, { formData: true, signal: controller.signal });
    if (!current()) return;
    if (!data.matched) { status.textContent = 'Не удалось узнать песню. Попробуй фрагмент погромче или без разговоров.'; return; }
    if (typeof data.title !== 'string' || !data.title.trim()) throw new Error('Не удалось прочитать результат. Попробуй ещё раз.');
    status.textContent = 'Песня найдена'; result.append(textElement('strong', '', data.title), textElement('p', 'secondary', data.artist || ''));
    const query = (typeof data.query === 'string' ? data.query : `${data.artist || ''} ${data.title}`).trim().slice(0, 150);
    const find = textElement('button', 'primary-button', 'Найти эту песню'); find.type = 'button';
    find.addEventListener('click', () => { closeSheet($('action-dialog'), { immediate: true }); switchTab('discover'); $('discover-query').value = query; updateDiscoverInput(); searchMusic({ preventDefault() {} }, { plainText: true }); });
    result.append(find);
  } catch (error) { if (current() && error.name !== 'AbortError') status.textContent = `${error.message}${error.retryAfter > 0 ? ` Повтори через ${error.retryAfter} с.` : ''}`; }
  finally { if (state.recognitionAbort === controller) state.recognitionAbort = null; }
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
    renderLibrary(); renderPlaylists(); renderDiscover(); if (state.libraryChild === 'mix') renderMix();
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

function confirmDelete(tracks) {
  const many = tracks.length > 1, count = `${tracks.length} ${plural(tracks.length, ['песню', 'песни', 'песен'])}`;
  const content = openActions(many ? `Удалить ${count}?` : 'Удалить песню?');
  content.append(textElement('p', 'secondary', `${many ? 'Они исчезнут' : `«${tracks[0].title}» исчезнет`} из библиотеки, избранного, плейлистов и очереди. Потом можно скачать заново.`));
  content.append(actionButton('Удалить из плеера', () => deleteTracks(tracks), 'menu-action danger', 'trash'));
  content.append(actionButton('Удалить и из чата', () => deleteTracks(tracks, true), 'menu-action danger', 'trash'));
  content.append(textElement('p', 'secondary', 'Второй вариант стирает и сообщения с MP3 в Telegram. Вернуть их нельзя.'));
  content.append(actionButton('Отмена', () => closeSheet($('action-dialog'))));
}

async function deleteTracks(tracks, fromChat = false) {
  const owner = state.userId, generation = state.sessionGeneration;
  const result = await request('/api/library/delete', { track_ids: tracks.map(track => track.id), from_chat: fromChat });
  if (state.userId !== owner || state.sessionGeneration !== generation) return;
  const deleted = new Set(result.deleted);
  // The next song may be deleted too, so only the playing one stays until the step.
  state.tracks = state.tracks.filter(item => !deleted.has(item.id) || item.id === state.current?.id);
  if (deleted.has(state.current?.id) && state.audio && !state.audio.paused) stepTrack(1);
  if (deleted.has(state.current?.id)) {
    retireAudio(); state.audio?.pause(); state.current = null; state.preview = null;
    $('now-playing').hidden = true; closeSheet($('track-details'), { immediate: true }); measurePlayer();
  } else if (deleted.has(state.preview?.id)) closeSheet($('track-details'), { immediate: true });
  state.tracks = state.tracks.filter(item => !deleted.has(item.id));
  for (const id of deleted) state.favorites.delete(id);
  state.playlists = state.playlists.map(playlist => ({ ...playlist, track_ids: playlist.track_ids.filter(id => !deleted.has(id)) }));
  state.queueUndo = null; state.preferences = validatePreferences(state.preferences, state.tracks); savePreferences();
  closeSheet($('action-dialog')); refreshQueueView(); renderPlaybackState();
  if (state.selection) endSelection();
  renderLibrary(); renderPlaylists(); renderDiscover(); renderHistory(); renderMix();
  if (fromChat) notice(result.chat_messages ? 'Сообщения из чата исчезнут в течение минуты.' : 'Удалено из плеера. Сообщений в чате не нашлось.', true);
}

function searchStorage() { try { return window.localStorage; } catch { return null; } }

function renderSearchRecents() {
  const fragment = document.createDocumentFragment();
  for (const query of state.searchRecents) {
    const button = textElement('button', 'chip recent-search', query);
    button.type = 'button';
    button.addEventListener('click', () => { $('discover-query').value = query; updateDiscoverInput(); searchMusic({ preventDefault() {} }, { plainText: searchQueries(query).length < 2 && !discoveryIdentity(query) }); });
    fragment.append(button);
  }
  $('discover-recents').replaceChildren(fragment);
  $('discover-recents').hidden = $('recents-heading').hidden = !state.searchRecents.length;
}

function renderDiscover() {
  const content = document.createDocumentFragment();
  const query = state.searchQuery;
  const linkId = discoveryIdentity(query);
  const owned = linkId ? state.tracks.filter(track => track.id === linkId && !track.hidden) : [...new Set(searchQueries(query).flatMap(text => localSearchTracks(state.tracks, text)))];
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
    const label = saved?.hidden ? visibility?.pending ? 'Возвращаем…' : visibility?.error ? `Повторить · ${visibility.error}` : 'Скрыта · Вернуть и включить' : job?.active ? job.message : job?.error ? `Повторить · ${job.error}` : 'Добавить и включить';
    copy.append(textElement('span', `discovery-play-label${job?.error ? ' import-error' : ''}`, label));
    select.append(art, copy); select.disabled = saved?.hidden ? Boolean(visibility?.pending) : Boolean(job?.active);
    select.setAttribute('aria-label', `${label}: ${result.title} — ${result.artist || 'YouTube'}`);
    select.addEventListener('click', () => {
      const selection = window.getSelection?.();
      if (selection?.toString() && select.contains(selection.anchorNode)) return;
      if (saved?.hidden) setTrackVisibility(saved, false, { play: true }); else addMusic(result);
    });
    row.append(select);
    if (!saved && !job?.active) {
      const download = textElement('button', 'discovery-download', ''); download.append(icon('download')); download.type = 'button';
      download.setAttribute('aria-label', `Скачать без включения: ${result.title} — ${result.artist || 'YouTube'}`);
      download.addEventListener('click', () => addMusic(result, { play: false }));
      row.append(download);
    }
    content.append(row);
  };
  const remote = results.filter(result => !state.tracks.some(track => track.id === (state.addJobs.get(result.id)?.trackId || result.id) && !track.hidden));
  if (remote.length) { content.append(textElement('h2', 'search-section-title', linkId ? 'По ссылке' : remote.some(result => result.query) ? 'Найдено' : 'В YouTube'));
    let group = '';
    for (const result of remote) {
      if (result.query && result.query !== group) { group = result.query; content.append(textElement('h3', 'search-query-title', group)); }
      appendResult(result);
    }
  }
  const pending = [...state.addJobs.values()].filter(job => (job.active || job.error) && !results.some(result => result.id === job.id));
  if (pending.length) { content.append(textElement('h2', 'search-section-title', `Загрузка: ${pending.length}`)); pending.forEach(job => appendResult(job.result)); }
  if (!query && !results.length && !pending.length) {
    const recent = state.tracks.filter(track => !track.hidden && !track.duplicate_of && track.supported !== false)
      .sort((a, b) => (Date.parse(b.added_at) || 0) - (Date.parse(a.added_at) || 0));
    if (recent.length) content.append(textElement('h2', 'search-section-title', 'Недавно добавленные'), ...recent.slice(0, 10).map(track => trackRow(track, recent)));
  }
  $('discover-results').replaceChildren(content);
}

function updateDiscoverInput() {
  state.searchRequest++;
  state.searchQuery = $('discover-query').value.trim(); state.searchResults = [];
  try { $('discover-submit').textContent = discoveryTarget(state.searchQuery).kind === 'link' ? 'Добавить песню' : 'Найти'; }
  catch { $('discover-submit').textContent = 'Найти'; }
  $('discover-status').textContent = state.searchQuery ? 'Сначала покажем песни из твоей библиотеки.' : 'Несколько песен раздели точкой с запятой или вставь списком.';
  renderDiscover();
}

async function searchMusic(event, { plainText = false } = {}) {
  event.preventDefault();
  const query = $('discover-query').value.trim();
  const requestId = ++state.searchRequest;
  state.searchQuery = query; state.searchResults = []; renderDiscover();
  try {
    if (query.length < 2) throw new Error('Напиши хотя бы 2 символа.');
    const queries = plainText ? [query] : searchQueries(query);
    if (!queries.length || queries.some(text => text.length < 2)) throw new Error('В каждом запросе нужно хотя бы 2 символа.');
    if (queries.length > 10) throw new Error('Можно искать до 10 песен за раз.');
    const targets = queries.map(text => plainText ? { kind: 'search', query: text } : discoveryTarget(text));
    const searches = targets.filter(target => target.kind === 'search');
    if (searches.some(target => target.query.length > 150)) throw new Error('Для поиска — до 150 символов. Ссылка YouTube может быть длиннее.');
    const links = targets.filter(target => target.kind === 'link').map(target => discoveryIdentity(target.url));
    if (links.some(id => !id)) throw new Error('Нужна ссылка на отдельную песню YouTube.');
    state.searchRecents = rememberSearch(searchStorage(), state.userId, query, state.searchRecents); renderSearchRecents();
    const adding = links.map(id => addMusic({ id, url: `https://www.youtube.com/watch?v=${id}`, title: 'Песня по ссылке YouTube', artist: '' }, { play: queries.length === 1 }));
    if (!searches.length) {
      $('discover-status').textContent = 'Песня и состояние добавления появятся ниже.';
      await Promise.all(adding);
      return;
    }
    const found = [], failed = [];
    for (const [index, { query: text }] of searches.entries()) {
      $('discover-status').textContent = searches.length > 1 ? `Ищем ${index + 1} из ${searches.length}: ${text}` : 'Ищем в YouTube…';
      if (state.searchFlight) { try { await state.searchFlight; } catch {} }
      if (requestId !== state.searchRequest) return;
      const flight = request(`/api/search?q=${encodeURIComponent(text)}`); state.searchFlight = flight;
      let data;
      try { data = await flight; }
      catch (error) { if (searches.length === 1) throw error; failed.push(text); data = {}; }
      finally { if (state.searchFlight === flight) state.searchFlight = null; }
      if (requestId !== state.searchRequest) return;
      if ((data.results || []).some(result => result.in_library && !state.tracks.some(track => track.id === result.id))) await refreshLibrary();
      if (requestId !== state.searchRequest) return;
      for (const result of (data.results || []).slice(0, searches.length > 1 ? 5 : 10)) {
        if (!found.some(item => item.id === result.id)) found.push(searches.length > 1 ? { ...result, query: text } : result);
      }
      state.searchResults = [...found]; renderDiscover();
    }
    const count = found.length + searches.flatMap(target => localSearchTracks(state.tracks, target.query)).length;
    $('discover-status').textContent = failed.length ? `Не удалось найти: ${failed.join('; ')}. Попробуй ещё раз.` : count ? 'Нажатие включает песню, стрелка только скачивает.' : 'Ничего не нашлось. Попробуй другое название.';
  } catch (error) { if (requestId === state.searchRequest) $('discover-status').textContent = error.message; }
}

async function addMusic(result, { play = true } = {}) {
  const id = discoveryIdentity(result.url) || result.id;
  if (!/^[A-Za-z0-9_-]{11}$/.test(id || '')) return;
  const intent = play ? noteMusicSelection() : null;
  const owner = state.userId, generation = state.sessionGeneration;
  const previous = state.addJobs.get(id);
  const saved = state.tracks.find(track => track.id === (previous?.trackId || id));
  if (saved) {
    if (!play) return;
    if (saved.hidden) { await setTrackVisibility(saved, false, { play: true }); return; }
    if (saved.supported === false) { renderDiscover(); return; }
    setContext([saved.id], false, saved.id);
    if (state.current?.id === saved.id) { if (state.audio?.paused) togglePlay(); } else playTrack(saved);
    return;
  }
  if (previous?.active && previous.owner === owner && previous.generation === generation) { if (play) previous.intent = intent; renderDiscover(); return; }
  const entry = { id, result: { ...result, id }, active: true, message: 'Отправляем на добавление…', intent, owner, generation };
  const currentEntry = () => state.userId === owner && state.sessionGeneration === generation && state.addJobs.get(id) === entry;
  state.addJobs.set(id, entry); renderDiscover();
  try {
    let { job } = await request('/api/library/add', { url: `https://www.youtube.com/watch?v=${id}`, ...(fastDownload() ? { fast: true } : {}) });
    if (!currentEntry()) return;
    const deadline = Date.now() + 60 * 60 * 1000;
    while (job.status !== 'done' && job.status !== 'error') {
      const message = job.stage === 'downloading' ? 'Скачиваем песню…' : job.stage === 'uploading' ? 'Сохраняем в библиотеку…' : job.message || 'В очереди на добавление…';
      if (entry.message !== message) { entry.message = message; renderDiscover(); }
      if (Date.now() > deadline) throw new Error('Добавление продолжается. Нажми ещё раз, чтобы проверить.');
      // Many queued songs share one polling budget.
      const active = [...state.addJobs.values()].filter(item => item.active).length;
      await new Promise(resolve => setTimeout(resolve, 1500 * Math.max(1, active)));
      if (!currentEntry()) return;
      ({ job } = await request(`/api/jobs/${encodeURIComponent(job.id)}`));
      if (!currentEntry()) return;
    }
    if (job.status === 'error') throw new Error(job.message || 'Не удалось добавить. Попробуй ещё раз.');
    entry.trackId = job.track_id;
    // Refresh in order, so an older response cannot hide a song that finished later.
    const refresh = state.libraryRefresh ? state.libraryRefresh.catch(() => {}).then(refreshLibrary) : refreshLibrary();
    state.libraryRefresh = refresh;
    const refreshed = await refresh.finally(() => { if (state.libraryRefresh === refresh) state.libraryRefresh = null; });
    if (!refreshed || !currentEntry()) return;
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

function fastDownload() {
  try { return window.localStorage.getItem(`musica.fast.v1.${state.userId}`) === '1'; } catch { return false; }
}

function renderDownloadMode() {
  const fast = fastDownload();
  $('download-mode').textContent = `Загрузка: ${fast ? 'быстрая' : 'обычная'}`;
  $('download-mode').setAttribute('aria-pressed', String(fast));
}

function openTransfer() {
  state.transfer ||= new PlaylistTransfer({
    request: (path, payload, options) => request(path, path === '/api/library/add' && fastDownload() ? { ...payload, fast: true } : payload, options),
    getIdentity: () => state.csrf ? `${state.userId}:${state.sessionGeneration}` : null,
    getTracks: () => state.tracks,
    openContent: () => { const content = openActions('Перенести музыку'); state.actionView = 'transfer'; return content; },
    isVisible: () => state.actionView === 'transfer' && $('action-dialog').open,
    onSaved: async playlist => {
      const owner = state.userId, generation = state.sessionGeneration;
      if (!state.csrf) return;
      if (!await refreshLibrary()) return;
      const result = await request('/api/playlists');
      if (owner !== state.userId || generation !== state.sessionGeneration) return;
      state.playlists = result.playlists; renderPlaylists();
      if (playlist?.id) notice(`Плейлист «${playlist.name}» сохранён`, true);
    },
  });
  state.transfer.show();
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
    setWeekFilter(Boolean(previous.week)); state.onlyFavorites = previous.favorites; $('favorites-filter').setAttribute('aria-pressed', String(state.onlyFavorites));
  }
}

function backGestureIdentity() {
  return JSON.stringify([state.userId, state.sessionGeneration, state.tab, state.selectedArtist, state.selectedPlaylist, state.libraryChild, state.onlyHidden]);
}

// Artists without a Telegram topic are not in the list, but their page opens too.
function openArtist(name) {
  closeSheet($('track-details'), { immediate: true });
  switchTab('artists', { root: true });
  $('search').value = ''; $('artist-filter').value = '';
  state.onlyFavorites = false; $('favorites-filter').setAttribute('aria-pressed', 'false');
  state.selectedArtist = name; state.artistListScrollY = 0; renderLibrary();
}

function canGoBack() {
  return Boolean(topSheet() || state.selection || (state.tab === 'artists' && state.selectedArtist !== null) || (state.tab === 'playlists' && state.selectedPlaylist !== null) || (state.tab === 'library' && (state.onlyHidden || state.libraryChild)));
}

function goBack() {
  state.backGesture?.cancel();
  const sheet = topSheet();
  if (sheet) { closeSheet(sheet); return; }
  if (state.selection) { endSelection(); return; }
  if (state.tab === 'artists' && state.selectedArtist !== null) {
    state.selectedArtist = null; renderLibrary();
    scrollPageTo({ top: state.artistListScrollY, behavior: 'instant' }); return;
  }
  if (state.tab === 'playlists' && state.selectedPlaylist !== null) {
    state.selectedPlaylist = null; renderPlaylists();
    scrollPageTo({ top: state.playlistListScrollY || 0, behavior: 'instant' }); return;
  }
  if (state.tab === 'library' && state.libraryChild === 'stats') { openLibraryChild('history'); return; }
  if (state.tab === 'library' && state.libraryChild) { state.libraryChild = null; switchTab('library'); return; }
  if (state.tab === 'library' && state.onlyHidden) { leaveHiddenLibrary(); renderLibrary(); scrollPageTo({ top: 0, behavior: 'instant' }); }
}

function syncBackButton() {
  const route = backGestureIdentity();
  if (state.backGestureRoute !== route) {
    state.backGestureRoute = route; state.backGestureEpoch = (state.backGestureEpoch || 0) + 1;
    state.backGesture?.cancel();
  }
  const available = canGoBack();
  $('page-back').hidden = !available || Boolean(topSheet()) || Boolean(state.selection) || (state.tab === 'artists' && state.selectedArtist !== null) || (state.tab === 'playlists' && state.selectedPlaylist !== null) || Boolean(state.libraryChild);
  if (available) telegram?.BackButton?.show(); else telegram?.BackButton?.hide();
}

$('back-to-artists').addEventListener('click', goBack);
$('back-to-playlists').addEventListener('click', goBack);
$('page-back').addEventListener('click', goBack);
$('continue-play').addEventListener('click', continueListening);
$('player-retry').addEventListener('click', () => retryTrack());
$('full-retry').addEventListener('click', () => {
  const track = state.preview; if (!track || !state.trackErrors.has(track.id)) return;
  if (track.id !== state.current?.id) setContext(state.previewContext, true, track.id);
  retryTrack(track);
});
$('sync-remote').addEventListener('click', () => state.sync?.useRemote());
$('sync-local').addEventListener('click', () => state.sync?.keepLocal());
$('open-history').addEventListener('click', () => openLibraryChild('history'));
$('week-filter').addEventListener('click', () => {
  if (state.onlyHidden) { leaveHiddenLibrary(); setWeekFilter(false); }
  setWeekFilter(!state.onlyWeek); renderLibrary();
});
$('select-tracks').addEventListener('click', () => state.selection ? endSelection() : startSelection());
$('selection-close').addEventListener('click', endSelection);
$('selection-all').addEventListener('click', toggleAllSelected);
$('selection-queue').addEventListener('click', queueSelected);
$('selection-playlist').addEventListener('click', () => choosePlaylist(selectedTracks()));
$('selection-delete').addEventListener('click', () => confirmDelete(selectedTracks()));
$('track-list').addEventListener('click', event => {
  const row = state.selection && event.target.closest('.track-row'); if (!row) return;
  event.preventDefault(); event.stopPropagation(); toggleSelected(row.dataset.trackId);
}, true);
$('open-mix').addEventListener('click', () => openMix('mix'));
$('open-forgotten').addEventListener('click', () => openMix('forgotten'));
$('history-back').addEventListener('click', goBack);
$('open-stats').addEventListener('click', () => openLibraryChild('stats'));
$('stats-back').addEventListener('click', goBack);
$('mix-back').addEventListener('click', goBack);
$('history-more').addEventListener('click', () => loadHistory());
$('history-refresh').addEventListener('click', () => loadHistory(true));
$('mix-refresh').addEventListener('click', () => loadMix(true));
$('mix-play').addEventListener('click', () => {
  noteMusicSelection(); const ids = state.mix.ids.filter(id => state.tracks.some(track => track.id === id && !track.hidden && track.supported !== false));
  if (!ids.length) return; setContext(ids, false, ids[0]); playTrack(state.tracks.find(track => track.id === ids[0]));
});
$('open-recognition').addEventListener('click', openRecognition);
$('open-transfer-search').addEventListener('click', openTransfer);
$('open-transfer-playlists').addEventListener('click', openTransfer);
window.addEventListener('focus', () => { if (state.csrf) state.sync?.refresh(); });
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden') {
    recordResume(true); cancelRecognition(); cleanupQueueDrag();
    if (state.actionView === 'recognition') closeSheet($('action-dialog'), { immediate: true });
  }
  else if (state.csrf) { state.sync?.refresh(); resumeBackgroundPlayback(); }
});
$('hidden-filter').addEventListener('click', () => {
  if (state.onlyHidden) { goBack(); return; }
  state.hiddenReturnFilters = { search: $('search').value, artist: $('artist-filter').value, favorites: state.onlyFavorites, week: state.onlyWeek };
  endSelection(); setWeekFilter(false);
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
  const ids = state.preferences.shuffle ? state.preferences.context : originalContextOrder();
  setContext(ids, true, state.preferences.contextTrack);
  savePreferences(); renderPreferences();
}
$('shuffle').addEventListener('click', toggleShuffle);
$('collection-shuffle').addEventListener('click', toggleShuffle);
$('collection-play').addEventListener('click', playCollection);
$('repeat').addEventListener('click', () => { const modes = ['off', 'all', 'one']; state.preferences.repeat = modes[(modes.indexOf(state.preferences.repeat) + 1) % 3]; state.queueUndo = null; savePreferences(); renderPreferences(); refreshQueueView(); });
$('show-queue').addEventListener('click', openQueue);
$('clear-recents').addEventListener('click', () => { state.searchRecents = clearSearches(searchStorage(), state.userId); renderSearchRecents(); });
bindQueueSwipe($('action-content'), {
  canSwipe: row => {
    const item = state.queueRows?.[Number(row.dataset.position)];
    return state.actionView === 'queue' && Boolean(item) && !item.repeat && (item.index !== null || item.id !== (state.preferences.contextTrack || state.current?.id));
  },
  onRemove: row => { const at = Number(row.dataset.position); removeUpcoming(state.queueRows[at], at); },
});
$('library-refresh').addEventListener('click', async () => { const button = $('library-refresh'); button.disabled = true; try { if (await refreshLibrary()) notice('Библиотека обновлена', true); } catch (error) { notice(error.message); } finally { button.disabled = false; } });
$('current-actions').addEventListener('click', () => { if (state.preview) openTrackActions(state.preview, null, state.previewContext.map(id => state.tracks.find(track => track.id === id)).filter(Boolean)); });
$('close-action').addEventListener('click', () => closeSheet($('action-dialog')));
$('action-dialog').addEventListener('close', () => { if (!$('action-dialog').open) { cleanupQueueDrag(); cancelRecognition(); state.actionView = null; state.queueRevision++; } });
$('action-dialog').addEventListener('sheetclosing', () => { cleanupQueueDrag(); if (state.actionView === 'recognition') cancelRecognition(); });
$('download-mode').addEventListener('click', () => {
  try { window.localStorage.setItem(`musica.fast.v1.${state.userId}`, fastDownload() ? '0' : '1'); } catch {}
  renderDownloadMode();
  notice(fastDownload() ? 'Новые песни сохраняются сразу в M4A, без конвертации.' : 'Новые песни конвертируются в MP3.', true);
});
$('discover-form').addEventListener('submit', searchMusic);
$('discover-query').addEventListener('input', updateDiscoverInput);
$('discover-query').addEventListener('paste', event => {
  const lines = searchQueries(event.clipboardData?.getData('text') || '');
  if (lines.length < 2) return;
  event.preventDefault();
  const input = event.currentTarget;
  input.setRangeText(lines.join('; ').slice(0, 1500), input.selectionStart, input.selectionEnd, 'end');
  updateDiscoverInput();
});
$('close-notice').addEventListener('click', () => { $('notice').hidden = true; });
let searchFrame;
$('search').addEventListener('input', () => { cancelAnimationFrame(searchFrame); searchFrame = requestAnimationFrame(renderLibrary); });
$('artist-filter').addEventListener('change', renderLibrary);
$('empty-action').addEventListener('click', () => {
  if (state.tab === 'artists' && !state.artistTopics.size) { switchTab('library'); return; }
  if (state.tracks.length) { $('search').value = ''; $('artist-filter').value = ''; state.onlyFavorites = false; setWeekFilter(false); state.selectedArtist = null; $('favorites-filter').setAttribute('aria-pressed', 'false'); renderLibrary(); }
  else switchTab('discover');
});
$('stats-to-library').addEventListener('click', () => switchTab('library', { root: true }));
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
$('detail-artist').addEventListener('click', () => { if (state.preview) openArtist(state.preview.artist); });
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
$('show-lyrics').addEventListener('click', () => {
  state.lyricsOpen = !state.lyricsOpen; state.lyricsShown = null;
  renderLyrics(); renderFullProgress();
});
for (const name of ['touchmove', 'wheel']) $('lyrics-panel').addEventListener(name, () => { state.lyricsTouched = Date.now(); }, { passive: true });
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
    if (id === 'full-seek') renderReels();
  });
  slider.addEventListener('change', () => {
    if (!canUse() || !Number.isFinite(state.audio.duration)) return;
    state.seeking = false; state.seekTarget = null;
    state.audio.currentTime = Math.max(0, Math.min(state.audio.duration, Number(slider.value)));
    if (!state.audio.seeking && !state.audio.paused) state.reporter?.playing(state.audio.currentTime, state.audio.playbackRate);
  });
}
window.addEventListener('pagehide', () => {
  recordResume(true); state.sync?.flush({ keepalive: true }); cancelRecognition(); cleanupQueueDrag();
  if (state.actionView === 'recognition') closeSheet($('action-dialog'), { immediate: true });
  transport.keepalive = true;
  if (state.audio) {
    state.reporter?.sample(state.audio.currentTime, state.audio.playbackRate);
    if (state.audio.paused || state.audio.ended) state.reporter?.transition('pause', playbackPosition());
    else state.reporter?.progress();
  }
});
window.addEventListener('pageshow', () => {
  if (state.csrf) state.sync?.refresh();
  resumeBackgroundPlayback();
  transport.keepalive = false;
  if (state.audio && !state.audio.paused && state.audio.readyState >= 3) state.reporter?.playing(state.audio.currentTime, state.audio.playbackRate);
});
const layoutObserver = new ResizeObserver(measurePlayer);
layoutObserver.observe($('now-playing'));
layoutObserver.observe($('bottom-nav'));
const topSheet = () => [...document.querySelectorAll('dialog[open]')].at(-1);
for (const dialog of [$('track-details'), $('action-dialog')]) {
  bindSheetGestures(dialog, { isTop: () => topSheet() === dialog, canDrag: target => !dialog.classList.contains('sheet-closing') && (Boolean(target?.closest?.('.details-header')) || !document.activeElement?.matches('input:not([type="range"]):not([type="button"]):not([type="submit"]),textarea,select')) });
  dialog.addEventListener('close', syncBackButton);
}
telegram?.BackButton?.onClick(goBack);
state.backGesture = bindBackGesture(document, {
  getTarget: () => document.querySelector('.view:not([hidden])'),
  getIdentity: () => `${state.backGestureEpoch || 0}:${backGestureIdentity()}`,
  canGoBack: () => Boolean(state.csrf) && !$('app').hidden && canGoBack() && !topSheet() && !document.activeElement?.matches('input,textarea,select'),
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
  telegram.disableVerticalSwipes?.();
  if (telegram.isVersionAtLeast?.('8.0') && telegram.requestFullscreen) { try { telegram.requestFullscreen(); } catch {} }
  try { telegram.setHeaderColor('#161513'); telegram.setBackgroundColor('#161513'); telegram.setBottomBarColor?.('#12110f'); } catch {}
  telegram.onEvent('activated', resumeBackgroundPlayback);
  telegram.onEvent('contentSafeAreaChanged', updateTelegramInsets);
  telegram.onEvent('safeAreaChanged', updateTelegramInsets);
  telegram.onEvent('fullscreenChanged', updateTelegramInsets);
  telegram.onEvent('viewportChanged', updateKeyboardLayout);
  updateTelegramInsets();
}
bindSystemMediaControls();
initialize();
