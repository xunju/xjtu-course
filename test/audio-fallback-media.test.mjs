// Fault injection with real media: track 1 silent, track 2 silent, both silent.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { selectLessonAudio } from '../src/course/audio-fallback.js';
import { extractAudioTrack, probeLocalAudio } from '../src/course/audio-extract.js';

const ffmpeg = process.env.FFMPEG || 'ffmpeg';
const available = spawnSync(ffmpeg, ['-version'], { stdio: 'ignore' }).status === 0;

function makeVideo(path, withAudio) {
  const args = ['-y', '-v', 'error', '-f', 'lavfi', '-i', 'testsrc=size=160x90:rate=5'];
  if (withAudio) args.push('-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=16000');
  args.push('-t', '2', '-pix_fmt', 'yuv420p', ...(withAudio ? ['-c:a', 'aac', '-shortest'] : ['-an']), path);
  const result = spawnSync(ffmpeg, args, { stdio: 'ignore' });
  assert.equal(result.status, 0, `ffmpeg failed for ${path}`);
}

async function scenario(t, { selected, track1Audio, track2Audio }) {
  const dir = await mkdtemp(join(tmpdir(), 'audio-fault-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const videos = { 1: join(dir, 'track-1.mp4'), 2: join(dir, 'track-2.mp4') };
  makeVideo(videos[1], track1Audio);
  makeVideo(videos[2], track2Audio);
  // The capture step probes the downloaded selected video; the other track's
  // audio metadata is unknown, exactly as with LMS player metadata.
  const candidates = ['1', '2'].map((track) => ({ track, url: `https://media.invalid/${track}`, ...(track === selected ? { hasAudio: probeLocalAudio(videos[track]) } : {}) }));
  const extracted = [];
  const result = await selectLessonAudio({
    candidates,
    selectedTrack: selected,
    probeAudio: probeLocalAudio,
    extractTrackAudio: async (track) => { extracted.push(track); return (await extractAudioTrack(videos[track], join(dir, `audio-${track}.m4a`))).path; },
  });
  return { ...result, extracted };
}

test('track 1 video without audio falls back to track 2 audio', { skip: !available && 'ffmpeg unavailable' }, async (t) => {
  const result = await scenario(t, { selected: '1', track1Audio: false, track2Audio: true });
  assert.deepEqual(result.extracted, ['2']);
  assert.deepEqual(result.audio, { audioSourceTrack: '2', audioFallback: true, audioWarning: 'fallback-track-2' });
  assert.equal(probeLocalAudio(result.audioPath), true);
});

test('track 2 video without audio falls back to track 1 audio', { skip: !available && 'ffmpeg unavailable' }, async (t) => {
  const result = await scenario(t, { selected: '2', track1Audio: true, track2Audio: false });
  assert.deepEqual(result.extracted, ['1']);
  assert.deepEqual(result.audio, { audioSourceTrack: '1', audioFallback: true, audioWarning: 'fallback-track-1' });
  assert.equal(probeLocalAudio(result.audioPath), true);
});

test('both tracks without audio report no-audio instead of unknown', { skip: !available && 'ffmpeg unavailable' }, async (t) => {
  const result = await scenario(t, { selected: '1', track1Audio: false, track2Audio: false });
  assert.deepEqual(result.extracted, ['2']);
  assert.equal(result.audioPath, null);
  assert.equal(result.error, null);
  assert.deepEqual(result.audio, { audioSourceTrack: null, audioFallback: false, audioWarning: 'no-audio' });
});

test('selected track audio is used without a misleading fallback label', { skip: !available && 'ffmpeg unavailable' }, async (t) => {
  const result = await scenario(t, { selected: '2', track1Audio: true, track2Audio: true });
  assert.deepEqual(result.extracted, []);
  assert.deepEqual(result.audio, { audioSourceTrack: '2', audioFallback: false, audioWarning: null });
});

test('selected track 1 with audio needs no extra download', { skip: !available && 'ffmpeg unavailable' }, async (t) => {
  const result = await scenario(t, { selected: '1', track1Audio: true, track2Audio: false });
  assert.deepEqual(result.extracted, []);
  assert.deepEqual(result.audio, { audioSourceTrack: '1', audioFallback: false, audioWarning: null });
});

// Classrooms that publish only track 0 (room camera, with audio) and track 2
// (screen, silent). Observed on the real 计算神经工程 course.
async function scenarioTracks(t, { selected, tracks }) {
  const dir = await mkdtemp(join(tmpdir(), 'audio-fault0-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const videos = {};
  for (const [track, withAudio] of Object.entries(tracks)) { videos[track] = join(dir, `track-${track}.mp4`); makeVideo(videos[track], withAudio); }
  const candidates = Object.keys(tracks).map((track) => ({ track, url: `https://media.invalid/${track}`, ...(track === selected ? { hasAudio: probeLocalAudio(videos[track]) } : {}) }));
  const extracted = [];
  const result = await selectLessonAudio({ candidates, selectedTrack: selected, probeAudio: probeLocalAudio, extractTrackAudio: async (track) => { extracted.push(track); return (await extractAudioTrack(videos[track], join(dir, `audio-${track}.m4a`))).path; } });
  return { ...result, extracted };
}

test('silent track 2 with only track 0 published falls back to track 0 audio', { skip: !available && 'ffmpeg unavailable' }, async (t) => {
  const result = await scenarioTracks(t, { selected: '2', tracks: { 2: false, 0: true } });
  assert.deepEqual(result.extracted, ['0']);
  assert.deepEqual(result.audio, { audioSourceTrack: '0', audioFallback: true, audioWarning: 'fallback-track-0' });
  assert.equal(probeLocalAudio(result.audioPath), true);
});

test('track 1 is still preferred over track 0 when both are published', { skip: !available && 'ffmpeg unavailable' }, async (t) => {
  const result = await scenarioTracks(t, { selected: '2', tracks: { 2: false, 1: true, 0: true } });
  assert.deepEqual(result.extracted, ['1']);
  assert.equal(result.audio.audioSourceTrack, '1');
});

test('silent tracks 2 and 0 end in no-audio', { skip: !available && 'ffmpeg unavailable' }, async (t) => {
  const result = await scenarioTracks(t, { selected: '2', tracks: { 2: false, 0: false } });
  assert.deepEqual(result.extracted, ['0']);
  assert.deepEqual(result.audio, { audioSourceTrack: null, audioFallback: false, audioWarning: 'no-audio' });
});
