import test from 'node:test';
import assert from 'node:assert/strict';
import {
  addMediaCandidates, attachStoryboard, createLessonMediaManifest, normalizeTrack,
  setManifestAudio, setManifestRoi, selectManifestTrack,
} from '../src/course/lesson-media-manifest.js';

test('manifest records selected track and redacts candidate URLs', () => {
  let manifest = createLessonMediaManifest({ courseId: 32324, lessonId: 1298000, requestedTrack: 'auto' });
  manifest = addMediaCandidates(manifest, [{ track: '2', sourceFileKey: '2-slide.mp4', playUrl: 'https://secret.invalid/a' }]);
  manifest = selectManifestTrack(manifest, { track: '2', sourceFileKey: '2-slide.mp4', trackEvidence: 'player-metadata' });
  assert.equal(manifest.selected.track, '2');
  assert.equal(manifest.candidates[0].redactedUrl, null);
  assert.equal(normalizeTrack('bogus'), 'auto');
});

test('manifest accepts normalized four point ROI and rejects invalid points', () => {
  let manifest = createLessonMediaManifest({ courseId: 32324, lessonId: 1298000 });
  manifest = setManifestRoi(manifest, { sourceTrack: '0', points: [{ x: 0.1, y: 0.1 }, { x: 0.9, y: 0.1 }, { x: 0.9, y: 0.9 }, { x: 0.1, y: 0.9 }] });
  assert.equal(manifest.roi.points.length, 4);
  assert.throws(() => setManifestRoi(manifest, { points: [{ x: 2, y: 0 }] }), /ROI/);
});

test('manifest records independent audio fallback state without media URLs', () => {
  let manifest = createLessonMediaManifest({ courseId: 32324, lessonId: 1298000 });
  manifest = addMediaCandidates(manifest, [{ track: '1', sourceName: '1-camera.mp4', hasAudio: false }, { track: '2', sourceName: '2-slide.mp4', hasAudio: true }]);
  manifest = setManifestAudio(manifest, manifest.candidates);
  assert.deepEqual(manifest.audio, { audioSourceTrack: '2', audioFallback: true, audioWarning: 'fallback-track-2' });
  assert.equal(JSON.stringify(manifest).includes('https://'), false);
});

test('manifest preserves string audio false metadata as false', () => {
  let manifest = createLessonMediaManifest({ courseId: '1', lessonId: '2' });
  manifest = addMediaCandidates(manifest, [
    { track: '1', hasAudio: 'false' },
    { track: '2', audioMissing: 'true' },
  ]);
  assert.deepEqual(manifest.candidates.map(({ track, hasAudio, audioMissing }) => ({ track, hasAudio, audioMissing })), [
    { track: '1', hasAudio: false, audioMissing: undefined },
    { track: '2', hasAudio: undefined, audioMissing: true },
  ]);
});

test('storyboard metadata is reduced to a stable manifest summary', () => {
  const manifest = createLessonMediaManifest({ courseId: 32324, lessonId: 1298000 });
  const next = attachStoryboard(manifest, {
    cuts: [1, 2], cells: [{ i: 1 }], sheets: [{ cells: [{ i: 1 }] }],
    audio: { summary: { loudness: -20 } }, transcript: { source: 'subtitle', segments: 3 },
    provenance: { version: 'test' },
  });
  assert.deepEqual(next.storyboard, { strategy: 'storyboard', version: 'test', cuts: 2, cells: 1, sheets: 1, audio: { hasSignal: true }, transcript: { source: 'subtitle', segments: 3 } });
});

test('storyboard summary carries exact selected frame times for OCR handoff', () => {
  const manifest = createLessonMediaManifest({ courseId: 32324, lessonId: 1298000 });
  const next = attachStoryboard(manifest, {
    sheets: [{ cells: [{ i: 1, sheet: 1, t_start: 0, t_end: 2, t_frame: 1.2, tier: 2, sharp: 8.5 }] }],
  });
  assert.deepEqual(next.storyboard.cellDetails, [{ i: 1, sheet: 1, from: 0, to: 2, frame: 1.2, tier: 2, sharp: 8.5 }]);
});
