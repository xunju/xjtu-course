import { StringDecoder } from 'node:string_decoder';

const stageNames = new Set(['scan', 'open', 'capture', 'download', 'frames', 'ocr', 'pdf', 'audit']);

// Child stdout may split a marker across chunks or end without a newline.
// Ignore unrelated output without retaining an unbounded diagnostic line.
export function pipelineStageParser(onStage) {
  const decoder = new StringDecoder('utf8');
  let pending = '';
  let oversized = false;
  function consume(text) {
    const lines = (pending + text).split(/\r?\n/);
    pending = lines.pop();
    for (const line of lines) {
      const match = !oversized && line.match(/^\[pipeline-stage\] (frames|ocr|pdf) (running|completed)$/);
      if (match) onStage?.(match[1], match[2]);
      oversized = false;
    }
    if (pending.length > 4096) { pending = ''; oversized = true; }
  }
  return {
    push: (chunk) => consume(typeof chunk === 'string' ? chunk : decoder.write(chunk)),
    end: () => consume(decoder.end() + '\n'),
  };
}

export function recordLessonStage(lesson, stage, status, at = new Date().toISOString()) {
  if (!stageNames.has(stage) || !['running', 'completed', 'failed'].includes(status)) throw new Error('Invalid lesson stage transition');
  lesson.stages = { ...(lesson.stages || {}), [stage]: status };
  const timeKey = { running: 'startedAt', completed: 'completedAt', failed: 'failedAt' }[status];
  lesson.stageTimes = { ...(lesson.stageTimes || {}), [stage]: { ...(lesson.stageTimes?.[stage] || {}), [timeKey]: at } };
}

export function resetLessonAttempt(lesson) {
  for (const key of ['error', 'failedAt', 'completedAt', 'successMarker', 'videoDeleted', 'cleanupError', 'videoBytes', 'downloadBytes', 'downloadTotalBytes']) delete lesson[key];
  lesson.stageTimes = {};
}

export function failLessonAttempt(lesson, error, at = new Date().toISOString()) {
  lesson.status = 'failed';
  lesson.error = String(error?.message ?? error);
  lesson.failedAt = at;
  for (const [stage, status] of Object.entries(lesson.stages || {})) {
    if (status === 'running') recordLessonStage(lesson, stage, 'failed', at);
  }
}
