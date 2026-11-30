import { discoveryIdentity } from './discovery.mjs';
import { youtubeCover } from './artwork.mjs';

export const MAX_EXPORT_BYTES = 1024 * 1024;
const key = value => String(value || '').normalize('NFKC').trim().replace(/\s+/g, ' ').toLocaleLowerCase('ru');
export function existingTransferTrack(item, tracks) {
  const matches = tracks.filter(track => key(track.title) === key(item.title) && key(track.performer || track.artist) === key(item.artist));
  return matches.length === 1 ? matches[0] : null;
}

// The session retains reviewed choices in memory while its sheet is closed.
// It never plays audio or changes the playback queue.
export class PlaylistTransfer {
  constructor({ request, getIdentity, getTracks, onSaved, openContent, isVisible,
    sleep = ms => new Promise(resolve => setTimeout(resolve, ms)), now = () => Date.now() }) {
    Object.assign(this, { request, getIdentity, getTracks, onSaved, openContent, isVisible, sleep, now });
    this.reset();
  }

  reset() {
    this.epoch = (this.epoch || 0) + 1; this.owner = this.getIdentity();
    this.playlists = []; this.rows = []; this.selected = 0; this.playlist = null;
    this.busy = false; this.searching = false; this.stopRequested = false; this.message = ''; this.text = ''; this.url = ''; this.coverageAccepted = false;
  }
  valid(epoch = this.epoch) { return epoch === this.epoch && Boolean(this.owner) && this.owner === this.getIdentity(); }
  show() {
    if (!this.valid()) this.reset();
    this.content = this.openContent(); this.render();
  }
  changed() { if (this.valid() && this.content && this.isVisible()) this.render(); }
  coverageReady() { return !this.playlists[this.selected]?.source?.requires_acknowledgement || this.coverageAccepted; }
  choosePlaylist(index) {
    if (this.busy || this.searching) return;
    this.selected = index; this.playlist = null; this.coverageAccepted = false;
    this.rows = (this.playlists[index]?.tracks || []).map(item => {
      const existing = existingTransferTrack(item, this.getTracks());
      const usable = existing && !existing.hidden && existing.supported !== false;
      return { ...item, query: item.query, candidates: [], chosen: usable ? { ...existing, existing: true } : null,
        selected: Boolean(usable), saved: false, message: existing?.hidden ? 'Песня скрыта. Верни её из скрытых, если хочешь перенести.' : usable ? 'Уже в библиотеке' : '', error: '' };
    });
    this.message = ''; this.changed();
  }
  async load(file) {
    if (this.busy || this.searching) return;
    const epoch = ++this.epoch;
    this.busy = true; this.message = 'Читаем список песен…'; this.changed();
    try {
      if (!file?.size || file.size > MAX_EXPORT_BYTES) throw new Error('Выбери непустой файл размером до 1 МБ.');
      const body = new FormData(); body.append('file', file, file.name || 'Перенесённая музыка.txt');
      const data = await this.request('/api/transfer/preview', body, { formData: true });
      if (!this.valid(epoch)) return;
      this.playlists = data.playlists; this.busy = false; this.choosePlaylist(0);
    } catch (error) { if (this.valid(epoch)) this.message = error.message; }
    finally { if (this.valid(epoch)) { this.busy = false; this.changed(); } }
  }
  async loadLink() {
    if (!this.valid() || this.busy || this.searching) return;
    const epoch = ++this.epoch;
    this.busy = true; this.message = 'Открываем плейлист…'; this.changed();
    try {
      const data = await this.request('/api/transfer/link', { url: this.url.trim() });
      if (!this.valid(epoch)) return;
      this.playlists = data.playlists; this.busy = false; this.choosePlaylist(0);
    } catch (error) { if (this.valid(epoch)) this.message = error.message; }
    finally { if (this.valid(epoch)) { this.busy = false; this.changed(); } }
  }
  async searchRow(row) {
    if (!this.valid() || !this.coverageReady() || this.busy || row.saved || row.pending) return;
    const epoch = this.epoch; row.pending = true; row.error = ''; row.message = 'Ищем версии…'; this.changed();
    try {
      if (row.query.trim().length < 2 || row.query.length > 150) throw new Error('Для поиска нужно от 2 до 150 символов.');
      const result = await this.request(`/api/search?q=${encodeURIComponent(row.query.trim())}`);
      if (!this.valid(epoch)) return;
      row.candidates = (result.results || []).filter(candidate => discoveryIdentity(candidate.url));
      row.message = row.candidates.length ? 'Выбери подходящую версию. Она не будет добавлена без твоего выбора.' : 'Ничего не найдено. Измени запрос и повтори.';
    } catch (error) { if (this.valid(epoch)) row.error = error.message; }
    finally { if (this.valid(epoch)) { row.pending = false; this.changed(); } }
  }
  async searchAll() {
    if (!this.valid() || !this.coverageReady() || this.busy || this.searching) return;
    const epoch = this.epoch; this.searching = true; this.stopRequested = false;
    for (const row of this.rows) {
      if (!this.valid(epoch) || this.stopRequested) break;
      if (!row.chosen && !row.candidates.length && !row.saved) {
        await this.searchRow(row);
        if (row.error) { this.message = 'Поиск приостановлен. Повтори поиск у песни с ошибкой.'; break; }
        if (!this.valid(epoch) || this.stopRequested) break;
        await this.sleep(500);
      }
    }
    if (this.valid(epoch)) { this.searching = false; this.changed(); }
  }
  async run() {
    if (!this.valid() || !this.coverageReady() || this.busy || this.searching) return;
    const epoch = this.epoch;
    const pending = this.rows.filter(row => row.selected && row.chosen && !row.saved);
    if (!pending.length) { this.message = 'Сначала выбери версии песен для переноса.'; this.changed(); return; }
    this.busy = true; this.stopRequested = false; this.message = 'Переносим выбранные песни…'; this.changed();
    try {
      if (!this.playlist) {
        const result = await this.request('/api/playlists', { name: this.playlists[this.selected].name });
        if (!this.valid(epoch)) return;
        this.playlist = result.playlist;
      }
      for (const row of pending) {
        if (!this.valid(epoch) || this.stopRequested) break;
        row.error = ''; row.message = 'Сохраняем…'; this.changed();
        try {
          let trackId = row.chosen.existing ? row.chosen.id : row.trackId;
          if (!trackId) {
            let job;
            if (row.jobId) {
              try { ({ job } = await this.request(`/api/jobs/${encodeURIComponent(row.jobId)}`)); }
              catch (error) { if (error.status === 404) row.jobId = null; throw error; }
            }
            else ({ job } = await this.request('/api/library/add', { url: row.chosen.url }));
            if (!this.valid(epoch)) return;
            row.jobId = job.id;
            const deadline = this.now() + 15 * 60 * 1000;
            while (!['done', 'error'].includes(job.status)) {
              row.message = job.message || 'Готовим песню…'; this.changed();
              if (this.now() > deadline) throw new Error('Добавление продолжается. Нажми «Продолжить перенос», чтобы проверить.');
              await this.sleep(2000);
              if (!this.valid(epoch)) return;
              ({ job } = await this.request(`/api/jobs/${encodeURIComponent(row.jobId)}`));
              if (!this.valid(epoch)) return;
            }
            if (job.status === 'error') { row.jobId = null; throw new Error(job.message || 'Не удалось добавить песню.'); }
            trackId = job.track_id; row.trackId = trackId;
          }
          if (!this.valid(epoch)) return;
          const result = await this.request(`/api/transfer/playlists/${encodeURIComponent(this.playlist.id)}/append`, { track_ids: [trackId] });
          if (!this.valid(epoch)) return;
          this.playlist = result.playlist; row.saved = true; row.message = 'Перенесено'; this.changed();
        } catch (error) {
          if (!this.valid(epoch)) return;
          // Stop on the first failure so later entries cannot overtake it.
          row.error = error.message; throw new Error('Перенос приостановлен. Уже добавленные песни сохранены. Исправь ошибку и продолжи.');
        }
      }
      if (this.valid(epoch)) this.message = this.stopRequested ? 'Перенос остановлен после текущей песни. Можно продолжить.' : 'Выбранные песни перенесены. Плейлист сохранён.';
    } catch (error) { if (this.valid(epoch)) this.message = error.message; }
    finally {
      if (this.valid(epoch)) {
        this.busy = false;
        try { await this.onSaved(this.playlist); } catch { this.message += ' Обнови библиотеку, если новые песни пока не появились.'; }
        if (this.valid(epoch)) this.changed();
      }
    }
  }
  render() {
    const content = this.content; if (!content) return;
    const el = (tag, text = '', className = '') => { const node = document.createElement(tag); node.textContent = text; node.className = className; return node; };
    const button = (label, action, className = 'chip') => { const node = el('button', label, className); node.type = 'button'; node.addEventListener('click', action); return node; };
    const locked = this.busy || this.searching;
    const fragment = document.createDocumentFragment();
    fragment.append(el('p', 'Spotify · Яндекс Музыка · Apple Music · другие сервисы', 'transfer-sources'),
      el('p', 'Вставь ссылку на открытый плейлист, проверь найденные версии и сохрани их здесь. Аудио найдём через поиск YouTube; версии могут отличаться от оригинала.', 'section-description'));
    const help = el('details', '', 'transfer-help'); help.append(el('summary', 'Какие ссылки и файлы поддерживаются?'));
    help.append(el('p', 'Spotify: в настройках конфиденциальности запроси «Скачать данные» и выбери JSON с плейлистами или сохранёнными песнями.'),
      el('p', 'Apple Music на Mac: выбери плейлист → Файл → Медиатека → Экспортировать плейлист → TXT.'),
      el('p', 'Для ссылки открой общий доступ к плейлисту и скопируй его адрес в Spotify, Яндекс Музыке или Apple Music. Пароли и подключение аккаунта не нужны. Если сервис отдаёт только часть списка, покажем предупреждение перед переносом.'),
      el('p', 'Для других сервисов или закрытых подборок используй CSV/TXT либо список «Исполнитель — Песня», по одной песне в строке.'),
      el('p', 'До 1 МБ; до 500 записей в плейлисте, 25 плейлистов и 1000 записей в одном файле. Список и выбор хранятся только до перезагрузки приложения.'));
    fragment.append(help);
    if (!this.playlists.length) {
      const form = el('form', '', 'transfer-link');
      const link = el('input'); link.type = 'url'; link.required = true; link.maxLength = 2048; link.inputMode = 'url'; link.enterKeyHint = 'go'; link.placeholder = 'Ссылка на плейлист'; link.setAttribute('aria-label', 'Ссылка на плейлист'); link.value = this.url; link.disabled = locked;
      link.addEventListener('input', () => { this.url = link.value; });
      const open = el('button', this.busy ? 'Открываем…' : 'Открыть плейлист', 'primary-button'); open.type = 'submit'; open.disabled = locked;
      form.addEventListener('submit', event => { event.preventDefault(); this.loadLink(); }); form.append(link, open); fragment.append(form);
      const fallback = el('details', '', 'transfer-help'); fallback.append(el('summary', 'Или загрузить файл / вставить список'));
      const label = el('label', 'Выбрать CSV, TXT или JSON', 'chip transfer-file');
      const file = document.createElement('input'); file.type = 'file'; file.accept = '.csv,.txt,.tsv,.json,text/plain,text/csv,application/json'; file.disabled = locked;
      file.setAttribute('aria-label', 'Файл со списком песен'); file.addEventListener('change', () => { const chosen = file.files?.[0]; if (chosen) this.load(chosen); }); label.append(file);
      const text = el('textarea'); text.rows = 5; text.placeholder = 'Исполнитель — Песня\nИсполнитель — Другая песня'; text.setAttribute('aria-label', 'Список песен'); text.value = this.text; text.maxLength = MAX_EXPORT_BYTES; text.disabled = locked;
      text.addEventListener('input', () => { this.text = text.value; });
      const read = button('Прочитать список', () => this.load(new File([this.text], 'Мой плейлист.txt', { type: 'text/plain' })), 'primary-button'); read.disabled = locked;
      fallback.append(label, text, read); fragment.append(fallback);
    } else {
      const source = this.playlists[this.selected];
      const select = document.createElement('select'); select.setAttribute('aria-label', 'Плейлист для переноса'); select.disabled = locked || Boolean(this.playlist);
      this.playlists.forEach((item, index) => { const option = el('option', `${item.name} · ${item.tracks.length} песен`); option.value = String(index); option.selected = index === this.selected; select.append(option); });
      select.addEventListener('change', () => this.choosePlaylist(Number(select.value)));
      const selected = this.rows.filter(row => row.selected && row.chosen && !row.saved).length;
      fragment.append(select, el('p', `${source.source_count} записей · повторов: ${source.duplicates} · без названия/исполнителя: ${source.omitted}`, 'secondary'));
      if (source.source) {
        const coverage = source.source;
        const summary = coverage.total_tracks === null ? `Доступно записей: ${coverage.loaded_tracks}. Полный размер плейлиста сервис не сообщил.` : `Получено ${coverage.loaded_tracks} из ${coverage.total_tracks} записей.`;
        fragment.append(el('p', summary, 'secondary'));
        if (coverage.requires_acknowledgement) {
          fragment.append(el('p', 'Доступен неполный или неподтверждённый список. Остальные песни не будут добавлены автоматически.', 'transfer-warning'));
          const label = el('label', '', 'transfer-choice'); const accept = el('input'); accept.type = 'checkbox'; accept.checked = this.coverageAccepted; accept.disabled = locked;
          accept.setAttribute('aria-label', 'Перенести только доступную часть'); accept.addEventListener('change', () => { this.coverageAccepted = accept.checked; this.changed(); });
          label.append(accept, el('span', 'Я согласен перенести только доступную часть')); fragment.append(label);
        }
      }
      const controls = el('div', '', 'transfer-controls');
      const search = button('Найти версии', () => this.searchAll()); search.disabled = locked || !this.coverageReady() || !this.rows.some(row => !row.chosen && !row.candidates.length && !row.saved);
      const run = button(`${this.playlist ? 'Продолжить перенос' : 'Перенести выбранные'} (${selected})`, () => this.run(), 'primary-button'); run.disabled = locked || !this.coverageReady() || !selected;
      controls.append(search, run);
      if (locked) controls.append(button(this.busy ? 'Остановить после текущей' : 'Остановить поиск', () => { this.stopRequested = true; this.message = 'Остановимся после текущего запроса.'; this.changed(); }));
      else controls.append(button('Другой список', () => { this.reset(); this.changed(); }));
      fragment.append(controls, el('p', 'Проверь название, исполнителя и длительность. Нажатие на версию выбирает её для переноса; музыка не включится.', 'secondary'));
      const list = el('div', '', 'transfer-list');
      this.rows.forEach((row, index) => {
        const article = el('article', '', 'transfer-row'); article.dataset.transferIndex = String(index);
        article.append(el('strong', `${index + 1}. ${row.title}`), el('p', row.artist, 'secondary'));
        if (row.chosen) {
          const label = el('label', '', 'transfer-choice'); const check = document.createElement('input'); check.type = 'checkbox'; check.checked = row.selected; check.disabled = locked || row.saved;
          check.setAttribute('aria-label', `Перенести: ${row.title}`); check.addEventListener('change', () => { row.selected = check.checked; this.changed(); });
          label.append(check, el('span', `${row.saved ? '✓ ' : ''}${row.chosen.title} — ${row.chosen.performer || row.chosen.artist || 'YouTube'}`)); article.append(label);
        }
        if (!row.saved) {
          const form = el('form', '', 'transfer-query'); const query = el('input'); query.type = 'search'; query.maxLength = 150; query.value = row.query; query.setAttribute('aria-label', `Найти версию: ${row.title}`); query.disabled = locked;
          query.addEventListener('input', () => { row.query = query.value; });
          const find = el('button', row.pending ? 'Ищем…' : 'Найти'); find.type = 'submit'; find.className = 'chip'; find.disabled = locked || !this.coverageReady() || row.pending;
          form.addEventListener('submit', event => { event.preventDefault(); this.searchRow(row); }); form.append(query, find); article.append(form);
          const choices = el('div', '', 'transfer-candidates');
          for (const candidate of row.candidates) {
            const owned = this.getTracks().find(track => track.id === candidate.id);
            const choose = button('', () => { if (this.busy || this.searching || row.saved) return; row.chosen = candidate; row.selected = true; row.jobId = null; row.trackId = null; row.error = ''; this.changed(); }, 'transfer-candidate');
            choose.disabled = locked || Boolean(owned?.hidden) || owned?.supported === false;
            choose.setAttribute('aria-pressed', String(row.chosen?.id === candidate.id));
            const cover = youtubeCover(candidate.id);
            if (cover) { const image = document.createElement('img'); image.src = cover; image.alt = ''; image.loading = 'lazy'; image.referrerPolicy = 'no-referrer'; choose.append(image); }
            const copy = el('span'); copy.append(el('strong', candidate.title), el('span', candidate.artist || 'YouTube', 'secondary'));
            if (candidate.duration_seconds > 0) copy.append(el('span', `${Math.floor(candidate.duration_seconds / 60)}:${String(Math.floor(candidate.duration_seconds % 60)).padStart(2, '0')}`, 'secondary'));
            if (owned?.hidden) copy.append(el('span', 'Скрыта · сначала верни из скрытых', 'secondary'));
            choose.append(copy); choices.append(choose);
          }
          article.append(choices);
        }
        if (row.message || row.error) article.append(el('p', row.error || row.message, row.error ? 'import-error' : 'secondary'));
        list.append(article);
      });
      fragment.append(list);
    }
    const status = el('p', this.message, 'transfer-status'); status.setAttribute('role', 'status'); fragment.append(status);
    if (this.busy || this.searching) fragment.append(el('p', 'Можно закрыть окно. Работа продолжится, пока приложение открыто; после перезагрузки начни со списка заново. Уже перенесённые песни сохранятся.', 'secondary'));
    const panel = el('div', '', 'transfer-content'); panel.append(fragment);
    content.replaceChildren(panel);
  }
}
