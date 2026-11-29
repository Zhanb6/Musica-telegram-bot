export class RecognitionRecorder {
  constructor({ mediaDevices = globalThis.navigator?.mediaDevices, Recorder = globalThis.MediaRecorder, onStatus = () => {}, onClip = () => {}, schedule = (callback, delay) => setTimeout(callback, delay), cancelTimer = timer => clearTimeout(timer) } = {}) {
    Object.assign(this, { mediaDevices, Recorder, onStatus, onClip, schedule, cancelTimer }); this.generation = 0; this.stream = null; this.recorder = null; this.timer = null;
  }
  supported() { return Boolean(this.mediaDevices?.getUserMedia && this.Recorder); }
  release() { this.cancelTimer(this.timer); this.timer = null; this.stream?.getTracks().forEach(track => track.stop()); this.stream = null; }
  async start() {
    this.cancel(); const generation = this.generation;
    if (!this.supported()) { this.onStatus('unsupported', 'Запись здесь недоступна. Загрузи короткий аудиофрагмент.'); return false; }
    this.onStatus('permission', 'Разреши доступ к микрофону.');
    try {
      const stream = await this.mediaDevices.getUserMedia({ audio: true });
      if (generation !== this.generation) { stream.getTracks().forEach(track => track.stop()); return false; }
      this.stream = stream;
      const mimeType = ['audio/webm;codecs=opus', 'audio/mp4', 'audio/ogg;codecs=opus', 'audio/webm'].find(type => this.Recorder.isTypeSupported?.(type));
      const recorder = new this.Recorder(stream, mimeType ? { mimeType } : undefined); this.recorder = recorder;
      const chunks = [];
      recorder.addEventListener('dataavailable', event => { if (generation === this.generation && event.data?.size) chunks.push(event.data); });
      recorder.addEventListener('error', () => { if (generation === this.generation) { this.cancel(); this.onStatus('error', 'Не удалось записать звук. Попробуй ещё раз или загрузи файл.'); } });
      recorder.addEventListener('stop', () => {
        if (generation !== this.generation) return; this.release();
        this.recorder = null;
        const blob = new Blob(chunks, { type: recorder.mimeType || mimeType || 'audio/webm' });
        if (!blob.size) { this.onStatus('error', 'Запись пустая. Попробуй ещё раз.'); return; }
        this.onStatus('ready', 'Проверяем фрагмент…'); this.onClip(blob);
      });
      recorder.start(); this.onStatus('recording', 'Записываем звук · до 12 секунд');
      this.timer = this.schedule(() => this.stop(), 12000); return true;
    } catch (error) {
      this.release(); if (generation !== this.generation) return false;
      this.onStatus('error', error?.name === 'NotAllowedError' ? 'Микрофон недоступен. Разреши его в настройках или загрузи файл.' : 'Не удалось включить микрофон. Можно загрузить аудиофрагмент.'); return false;
    }
  }
  stop() { this.cancelTimer(this.timer); this.timer = null; if (this.recorder?.state !== 'inactive') this.recorder?.stop(); }
  cancel() { this.generation++; this.release(); const recorder = this.recorder; this.recorder = null; if (recorder?.state !== 'inactive') { try { recorder?.stop(); } catch {} } }
}
