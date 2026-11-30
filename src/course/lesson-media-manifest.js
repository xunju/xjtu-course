/**
 * Common lesson media manifest shared by LMS capture, storyboard sampling and
 * the existing course PDF pipeline. The manifest is deliberately data-only so
 * a failed capture can be retried without rebuilding the whole job.
 */

export const LESSON_MEDIA_MANIFEST_VERSION = 1;
import { resolveAudioFallback } from './audio-fallback.js';

const TRACKS = new Set(['auto', '0', '1', '2']);

function normalizeBoolean(value) {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') return value === 0 ? false : value === 1 ? true : null;
  if (typeof value === 'string') {
    const text = value.trim().toLowerCase();
    if (['false', '0', 'no', 'none', 'silent', 'missing', 'null', ''].includes(text)) return false;
    if (['true', '1', 'yes', 'audio', 'present', 'ok'].includes(text)) return true;
  }
  return null;
}

export function normalizeTrack(value = 'auto') {
  const track = String(value ?? 'auto').toLowerCase();
  return TRACKS.has(track) ? track : 'auto';
}

export function createLessonMediaManifest({ courseId, lessonId, title = '', requestedTrack = 'auto', source = 'xjtu-lms' } = {}) {
  if (!/^\d+$/.test(String(courseId ?? ''))) throw new Error('courseId must be numeric');
  if (!/^\d+$/.test(String(lessonId ?? ''))) throw new Error('lessonId must be numeric');
  return {
    version: LESSON_MEDIA_MANIFEST_VERSION,
    source,
    courseId: String(courseId),
    lessonId: String(lessonId),
    title: String(title),
    requestedTrack: normalizeTrack(requestedTrack),
    candidates: [],
    selected: null,
    audio: { audioSourceTrack: null, audioFallback: false, audioWarning: 'unknown' },
    roi: null,
    storyboard: null,
    outputs: {},
    attempts: [],
  };
}

export function addMediaCandidates(manifest, candidates = []) {
  const next = candidates.filter((item) => item && typeof item === 'object').map((item) => {
    const hasAudio = normalizeBoolean(item.hasAudio);
    const audioMissing = normalizeBoolean(item.audioMissing);
    return {
      track: String(item.track ?? ''),
      sourceName: item.sourceName ?? item.sourceFileKey ?? null,
      label: item.label ?? null,
      expectedBytes: Number.isFinite(Number(item.expectedBytes ?? item.bytes)) ? Number(item.expectedBytes ?? item.bytes) : null,
      evidence: item.trackEvidence ?? item.evidence ?? null,
      redactedUrl: item.redactedUrl ?? null,
      ...(hasAudio === null ? {} : { hasAudio }),
      ...(audioMissing === null ? {} : { audioMissing }),
    };
  });
  const merged = new Map((manifest.candidates ?? []).map((item) => [`${item.track}:${item.sourceName ?? ''}`, item]));
  for (const item of next) merged.set(`${item.track}:${item.sourceName ?? ''}`, item);
  return { ...manifest, candidates: [...merged.values()] };
}

/** Attach the independent audio decision used by transcript/summary flows. */
export function setManifestAudio(manifest, candidates = [], options = {}) {
  return { ...manifest, audio: resolveAudioFallback(candidates, options) };
}

export function selectManifestTrack(manifest, candidate, requestedTrack = manifest?.requestedTrack) {
  if (!candidate) return { ...manifest, selected: null, requestedTrack: normalizeTrack(requestedTrack) };
  return {
    ...manifest,
    requestedTrack: normalizeTrack(requestedTrack),
    selected: {
      track: String(candidate.track ?? ''),
      sourceName: candidate.sourceName ?? candidate.sourceFileKey ?? null,
      evidence: candidate.trackEvidence ?? candidate.evidence ?? null,
      expectedBytes: candidate.expectedBytes ?? candidate.bytes ?? null,
    },
  };
}

export function validateRoi(roi) {
  if (!roi || typeof roi !== 'object') return null;
  const points = Array.isArray(roi.points) ? roi.points : [];
  if (points.length !== 4 || points.some((p) => !Number.isFinite(Number(p.x)) || !Number.isFinite(Number(p.y)))) return null;
  if (points.some((p) => Number(p.x) < 0 || Number(p.x) > 1 || Number(p.y) < 0 || Number(p.y) > 1)) return null;
  return {
    points: points.map((p) => ({ x: Number(p.x), y: Number(p.y) })),
    sourceTrack: String(roi.sourceTrack ?? ''),
    aspect: Number.isFinite(Number(roi.aspect)) ? Number(roi.aspect) : null,
    method: String(roi.method ?? 'perspective'),
  };
}

export function setManifestRoi(manifest, roi) {
  const normalized = validateRoi(roi);
  if (roi && !normalized) throw new Error('ROI 必须包含四个 0..1 范围内的点');
  return { ...manifest, roi: normalized };
}

export function attachStoryboard(manifest, storyboard, { strategy = 'storyboard' } = {}) {
  if (!storyboard || typeof storyboard !== 'object') return { ...manifest, storyboard: null };
  const cells = (Array.isArray(storyboard.sheets) ? storyboard.sheets.flatMap((sheet) => sheet?.cells ?? []) : [])
    .map((cell) => ({
      i: Number(cell.i),
      sheet: Number(cell.sheet),
      from: Number(cell.t_start),
      to: Number(cell.t_end),
      frame: Number(cell.t_frame),
      tier: Number(cell.tier),
      ...(cell.via ? { via: String(cell.via) } : {}),
      ...(cell.sharp !== undefined ? { sharp: Number(cell.sharp) } : {}),
    }))
    .filter((cell) => Number.isFinite(cell.i) && Number.isFinite(cell.from)
      && Number.isFinite(cell.to) && Number.isFinite(cell.frame));
  return {
    ...manifest,
    storyboard: {
      strategy,
      version: storyboard.provenance?.version ?? storyboard.version ?? null,
      cuts: Array.isArray(storyboard.cuts) ? storyboard.cuts.length : 0,
      cells: Array.isArray(storyboard.cells) ? storyboard.cells.length : (storyboard.sheets ?? []).reduce((n, s) => n + (s.cells?.length ?? 0), 0),
      sheets: Array.isArray(storyboard.sheets) ? storyboard.sheets.length : 0,
      ...(cells.length ? { cellDetails: cells } : {}),
      audio: storyboard.audio ? { hasSignal: Boolean(storyboard.audio.summary || storyboard.audio.samples) } : null,
      transcript: storyboard.transcript ? { source: storyboard.transcript.source ?? null, segments: storyboard.transcript.segments ?? 0 } : null,
    },
  };
}

export function attachOutput(manifest, output = {}) {
  return { ...manifest, outputs: { ...(manifest.outputs ?? {}), ...output } };
}
