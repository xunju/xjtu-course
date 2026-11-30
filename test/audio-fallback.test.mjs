import test from 'node:test';
import assert from 'node:assert/strict';
import { probeAudioCandidate, probeAudioCandidates, resolveAudioFallback } from '../src/course/audio-fallback.js';

test('prefers track 1 when both candidates have audio', () => {
  assert.deepEqual(resolveAudioFallback([
    { track: '1', hasAudio: true },
    { track: '2', hasAudio: true },
  ]), { audioSourceTrack: '1', audioFallback: false, audioWarning: null });
});

test('falls back to track 2 when track 1 is silent', () => {
  assert.deepEqual(resolveAudioFallback([
    { track: '1', hasAudio: false },
    { track: '2', hasAudio: true },
  ]), { audioSourceTrack: '2', audioFallback: true, audioWarning: 'fallback-track-2' });
});

test('falls back when track 1 is missing entirely', () => {
  assert.deepEqual(resolveAudioFallback([{ track: '2', audioTracks: [{ codec: 'aac' }] }]), {
    audioSourceTrack: '2', audioFallback: true, audioWarning: 'fallback-track-2',
  });
});

test('reports no-audio when both tracks are explicitly silent', () => {
  assert.deepEqual(resolveAudioFallback([
    { track: '1', audio: { codec: 'none' } },
    { track: '2', formats: [{ acodec: 'none' }] },
  ]), { audioSourceTrack: null, audioFallback: false, audioWarning: 'no-audio' });
});

test('does not call missing audio metadata no-audio', () => {
  assert.deepEqual(resolveAudioFallback([
    { track: '1' },
    { track: '2' },
  ]), { audioSourceTrack: null, audioFallback: false, audioWarning: 'unknown' });
  assert.deepEqual(resolveAudioFallback([
    { track: '1', hasAudio: false },
    { track: '2' },
  ]), { audioSourceTrack: null, audioFallback: false, audioWarning: 'unknown' });
});

test('probes common metadata shapes and keeps track presence', () => {
  assert.equal(probeAudioCandidate({ hasAudio: false }), false);
  assert.equal(probeAudioCandidate({ audioTracks: [{ codec: 'aac' }] }), true);
  assert.equal(probeAudioCandidate({ formats: [{ acodec: 'none' }] }), false);
  assert.deepEqual(probeAudioCandidates([
    { track: '1', sourceFileKey: '1-camera.mp4', hasAudio: false },
    { track: '2', sourceFileKey: '2-ppt.mp4', audioUrl: 'memory://audio' },
  ]), {
    '1': { present: true, hasAudio: false },
    '2': { present: true, hasAudio: true },
  });
});
