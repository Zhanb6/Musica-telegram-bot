import test from 'node:test';
import assert from 'node:assert/strict';
import { RecognitionRecorder } from '../player/static/recognition.mjs';
function stream() { const track = { stopped: 0, stop() { this.stopped++; } }; return { track, getTracks: () => [track] }; }
class Recorder {
  static instances = [];
  static isTypeSupported(type) { return type === 'audio/webm;codecs=opus'; }
  constructor(stream, options) { this.stream = stream; this.mimeType = options?.mimeType; this.events = {}; this.state = 'inactive'; Recorder.instances.push(this); }
  addEventListener(name, callback) { this.events[name] = callback; }
  start() { this.state = 'recording'; }
  stop() { this.state = 'inactive'; this.events.dataavailable?.({ data: new Blob(['public-fixture'], { type: this.mimeType }) }); this.events.stop?.(); }
}
function environment(mediaDevices = { getUserMedia: async () => stream() }, Record = Recorder) {
  const statuses = [], clips = [], timers = new Map(); let count = 0;
  const recorder = new RecognitionRecorder({ mediaDevices, Recorder: Record, onStatus: (...value) => statuses.push(value), onClip: blob => clips.push(blob), schedule: (callback, delay) => { timers.set(++count, { callback, delay }); return count; }, cancelTimer: id => timers.delete(id) });
  return { recorder, statuses, clips, timers };
}

test('recording stops at 12 seconds, uploads a real blob and releases every track', async () => {
  const audio = stream(); const { recorder, clips, timers } = environment({ getUserMedia: async () => audio });
  await recorder.start(); const timer = [...timers.values()][0]; assert.equal(timer.delay, 12000); timer.callback();
  assert.equal(clips.length, 1); assert.ok(clips[0].size > 0); assert.equal(audio.track.stopped, 1); assert.equal(timers.size, 0);
});

test('cancel while permission pending stops a late stream and never uploads it', async () => {
  let grant; const audio = stream(); const { recorder, clips } = environment({ getUserMedia: () => new Promise(resolve => { grant = resolve; }) });
  const start = recorder.start(); recorder.cancel(); grant(audio); await start;
  assert.equal(audio.track.stopped, 1); assert.equal(clips.length, 0);
});

test('cancel recording prevents a clip and clears its timer', async () => {
  const audio = stream(); const { recorder, clips, timers } = environment({ getUserMedia: async () => audio });
  await recorder.start(); recorder.cancel(); assert.equal(audio.track.stopped, 1); assert.equal(clips.length, 0); assert.equal(timers.size, 0);
});

test('an old delayed stop event cannot release a newer recording stream', async () => {
  const streams = [stream(), stream()]; let index = 0;
  class Delayed extends Recorder { stop() { this.state = 'inactive'; } }
  const { recorder } = environment({ getUserMedia: async () => streams[index++] }, Delayed);
  await recorder.start(); const old = recorder.recorder; recorder.cancel(); await recorder.start(); old.events.stop();
  assert.equal(streams[1].track.stopped, 0); recorder.cancel(); assert.equal(streams[1].track.stopped, 1);
});

test('unsupported and denied microphones show honest file fallback, with no clip', async () => {
  const unsupported = environment({}, null); assert.equal(await unsupported.recorder.start(), false); assert.match(unsupported.statuses.at(-1)[1], /Загрузи/);
  const denied = environment({ getUserMedia: async () => { throw Object.assign(new Error(), { name: 'NotAllowedError' }); } });
  assert.equal(await denied.recorder.start(), false); assert.match(denied.statuses.at(-1)[1], /настройках/); assert.equal(denied.clips.length, 0);
});
