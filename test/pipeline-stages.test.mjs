import test from 'node:test';
import assert from 'node:assert/strict';
import { pipelineStageParser, recordLessonStage, resetLessonAttempt, failLessonAttempt } from '../src/course/pipeline-stages.js';

test('pipeline markers survive every byte boundary and an unterminated final line', () => {
  const received = [];
  const parser = pipelineStageParser((...args) => received.push(args));
  const data = Buffer.from('诊断输出\r\n[pipeline-stage] frames running\r\n[pipeline-stage] frames completed\n[pipeline-stage] ocr running\n[pipeline-stage] ocr completed\n[pipeline-stage] pdf running\n[pipeline-stage] pdf completed');
  for (const byte of data) parser.push(Buffer.from([byte]));
  parser.end();
  assert.deepEqual(received, ['frames', 'ocr', 'pdf'].flatMap((stage) => [[stage, 'running'], [stage, 'completed']]));
});

test('pipeline parser ignores invalid and oversized lines and recovers on the next line', () => {
  const received = [];
  const parser = pipelineStageParser((...args) => received.push(args));
  parser.push('x'.repeat(5000));
  parser.push('[pipeline-stage] pdf completed\n[pipeline-stage] fake running\n[pipeline-stage] ocr failed\n');
  parser.push('[pipeline-stage] ocr running\n');
  parser.end();
  assert.deepEqual(received, [['ocr', 'running']]);
});

test('failed attempts mark only the active stage and preserve its timestamps', () => {
  const lesson = { stages: { frames: 'completed', ocr: 'pending', pdf: 'pending' } };
  recordLessonStage(lesson, 'ocr', 'running', 'start');
  failLessonAttempt(lesson, new Error('OCR unavailable'), 'end');
  assert.equal(lesson.status, 'failed');
  assert.equal(lesson.error, 'OCR unavailable');
  assert.equal(lesson.failedAt, 'end');
  assert.deepEqual(lesson.stages, { frames: 'completed', ocr: 'failed', pdf: 'pending' });
  assert.deepEqual(lesson.stageTimes.ocr, { startedAt: 'start', failedAt: 'end' });
});

test('retries discard stale errors, completion times and download progress, not lesson identity', () => {
  const lesson = { lessonId: '123', attempts: 2, createdAt: 'created', stages: { frames: 'pending' }, error: 'old', failedAt: 'old', completedAt: 'old', stageTimes: { ocr: { failedAt: 'old' } }, downloadBytes: 100, downloadTotalBytes: 100, videoBytes: 100, videoDeleted: true, successMarker: 'old', cleanupError: 'old' };
  resetLessonAttempt(lesson);
  assert.deepEqual(lesson, { lessonId: '123', attempts: 2, createdAt: 'created', stages: { frames: 'pending' }, stageTimes: {} });
  recordLessonStage(lesson, 'frames', 'running', 'new-start');
  recordLessonStage(lesson, 'frames', 'completed', 'new-end');
  assert.deepEqual(lesson.stageTimes.frames, { startedAt: 'new-start', completedAt: 'new-end' });
  assert.throws(() => recordLessonStage(lesson, 'invalid', 'running'), /Invalid/);
});
