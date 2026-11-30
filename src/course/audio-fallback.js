/**
 * Pure audio-track selection for XJTU's dual-camera captures.
 *
 * Track 1 is preferred because it is the usual presentation/PPT source. If
 * it is absent or has no usable audio, track 2 is selected when it carries
 * audio. The module only inspects candidate metadata; probing a file remains
 * the caller's responsibility.
 */

const AUDIO_TRACKS = new Set(['1', '2']);
const NO_AUDIO_VALUES = new Set(['', '0', 'false', 'none', 'no', 'no-audio', 'silent', 'missing', 'null']);
const HAS_AUDIO_VALUES = new Set(['1', 'true', 'audio', 'present', 'yes', 'ok']);

function normalizeTrack(value) {
  const track = String(value ?? '').toLowerCase();
  return AUDIO_TRACKS.has(track) ? track : null;
}

function booleanLike(value) {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number' && (value === 0 || value === 1)) return value === 1;
  if (typeof value !== 'string') return null;
  const text = value.trim().toLowerCase();
  if (NO_AUDIO_VALUES.has(text)) return false;
  if (HAS_AUDIO_VALUES.has(text)) return true;
  return null;
}

function codecHasAudio(value) {
  if (value === undefined || value === null) return null;
  const text = String(value).trim().toLowerCase();
  return text === '' || text === 'none' || text === 'null' ? false : true;
}

function inspectAudio(value, seen = new Set()) {
  if (value === undefined || value === null) return null;
  const direct = booleanLike(value);
  if (direct !== null) return direct;
  if (typeof value === 'string') return null;
  if (typeof value !== 'object') return null;
  if (seen.has(value)) return null;
  seen.add(value);

  if (typeof value.hasAudio === 'boolean') return value.hasAudio;
  if (typeof value.audioMissing === 'boolean') return !value.audioMissing;
  if (typeof value.silent === 'boolean') return !value.silent;
  for (const key of ['codec', 'acodec', 'audioCodec']) {
    if (key in value) return codecHasAudio(value[key]);
  }
  for (const key of ['tracks', 'streams', 'audioTracks', 'audioStreams']) {
    if (!(key in value) || !Array.isArray(value[key])) continue;
    if (value[key].length === 0) return false;
    const statuses = value[key].map((item) => {
      const kind = String(item?.type ?? item?.kind ?? item?.mediaType ?? '').toLowerCase();
      if (kind && !/(audio|sound)/i.test(kind)) return false;
      return inspectAudio(item, seen);
    });
    if (statuses.some((status) => status === true)) return true;
    if (statuses.every((status) => status === false)) return false;
  }
  if (Array.isArray(value)) {
    if (value.length === 0) return false;
    const statuses = value.map((item) => inspectAudio(item, seen));
    if (statuses.some((status) => status === true)) return true;
    if (statuses.every((status) => status === false)) return false;
  }
  for (const key of ['audioUrl', 'audioURL', 'audioPath', 'audioFile', 'audioSource']) {
    if (typeof value[key] === 'string') return value[key].trim() !== '';
  }
  return null;
}

/** Return whether one candidate explicitly carries an audio stream. */
export function probeAudioCandidate(candidate) {
  if (!candidate || typeof candidate !== 'object') return null;
  for (const key of ['hasAudio', 'audioMissing', 'silent']) {
    if (key in candidate) {
      const value = booleanLike(candidate[key]);
      if (value !== null) return key === 'audioMissing' ? !value : key === 'silent' ? !value : value;
    }
  }
  if ('audio' in candidate) {
    const value = inspectAudio(candidate.audio);
    if (value !== null) return value;
  }
  if (Array.isArray(candidate.formats)) {
    const codecs = candidate.formats.filter((format) => format && 'acodec' in format).map((format) => codecHasAudio(format.acodec));
    if (codecs.some((value) => value === true)) return true;
    if (codecs.length > 0 && codecs.every((value) => value === false)) return false;
  }
  const nested = inspectAudio(candidate);
  return nested;
}

function candidateTrack(candidate) {
  const explicit = normalizeTrack(candidate?.track ?? candidate?.trackId ?? candidate?.sourceTrack ?? candidate?.videoTrack);
  if (explicit) return explicit;
  const source = String(candidate?.sourceFileKey ?? candidate?.sourceName ?? '');
  return normalizeTrack(source.match(/^([12])(?:-|_|$)/)?.[1]);
}

/**
 * Probe all track 1/2 candidates.
 *
 * Each result records presence separately from audio state so callers can
 * distinguish a missing track from an explicitly silent one.
 */
export function probeAudioCandidates(candidates = []) {
  const result = {
    '1': { present: false, hasAudio: null },
    '2': { present: false, hasAudio: null },
  };
  for (const candidate of candidates ?? []) {
    const track = candidateTrack(candidate);
    if (!track) continue;
    const row = result[track];
    row.present = true;
    const status = probeAudioCandidate(candidate);
    if (status === true) row.hasAudio = true;
    else if (status === false && row.hasAudio === null) row.hasAudio = false;
  }
  return result;
}

/**
 * Select an audio source, preferring track 1 and falling back to track 2.
 *
 * `audioWarning` is a stable code suitable for a manifest/UI layer:
 * `fallback-track-2` means track 1 was unavailable or silent, while
 * `no-audio` means both candidates were probed and neither exposes an audio
 * stream; `unknown` means the metadata was insufficient to decide.
 */
export function resolveAudioFallback(candidates = [], { preferredTrack = '1', fallbackTrack = '2' } = {}) {
  const preferred = normalizeTrack(preferredTrack) ?? '1';
  const fallback = normalizeTrack(fallbackTrack) ?? (preferred === '1' ? '2' : '1');
  const inspected = probeAudioCandidates(candidates);
  const first = inspected[preferred];
  const second = inspected[fallback];
  if (first.hasAudio === true) return { audioSourceTrack: preferred, audioFallback: false, audioWarning: null };
  if (second.hasAudio === true) return { audioSourceTrack: fallback, audioFallback: true, audioWarning: `fallback-track-${fallback}` };
  // Missing metadata is different from a confirmed silent stream. Do not
  // tell the user that both tracks have no audio until both candidates were
  // actually probed and reported false.
  if (first.hasAudio === null || second.hasAudio === null) {
    return { audioSourceTrack: null, audioFallback: false, audioWarning: 'unknown' };
  }
  return { audioSourceTrack: null, audioFallback: false, audioWarning: 'no-audio' };
}

// Descriptive alias for callers that model this as a selection operation.
export const selectAudioSource = resolveAudioFallback;

/**
 * Decide and, when needed, fetch the lesson audio.
 *
 * `extractTrackAudio(track)` downloads the other track and returns a local
 * audio path (or null); `probeAudio(path)` returns true/false/null. Both are
 * injected so the batch can use the logged-in LMS session while tests use
 * local fixture files. The selected video's own audio is used when it is the
 * best available source; the user-facing "fallback" label is only set when a
 * track that was actually found unusable was replaced.
 *
 * Preference is track 1, then 2. Some classrooms only publish tracks 0 and 2
 * (track 0 is the room camera, which carries the lecture audio), so track 0
 * is the last resort when the preferred tracks are absent or silent.
 */
const AUDIO_ORDER = ['1', '2', '0'];

function trackId(value) {
  const track = String(value ?? '');
  return AUDIO_ORDER.includes(track) ? track : null;
}

function rowStatus(rows, track) {
  const matching = rows.filter((item) => trackId(item.track ?? item.trackId ?? item.sourceTrack) === track);
  if (!matching.length) return { present: false, hasAudio: null };
  const statuses = matching.map((item) => probeAudioCandidate(item));
  return { present: true, hasAudio: statuses.includes(true) ? true : statuses.every((value) => value === false) ? false : null };
}

export async function selectLessonAudio({ candidates = [], selectedTrack = null, extractTrackAudio = async () => null, probeAudio = () => null } = {}) {
  let rows = (candidates || []).map((item) => ({ ...item }));
  const selected = trackId(selectedTrack);
  const status = (track) => rowStatus(rows, track);
  const decision = resolveAudioFallback(rows);
  let order = [];
  if (decision.audioSourceTrack) order = [decision.audioSourceTrack];
  else if (status(selected).hasAudio === false) {
    // The selected video is silent: try every other present track that is
    // not known to be silent, in preference order.
    order = AUDIO_ORDER.filter((track) => track !== selected && status(track).present && status(track).hasAudio !== false);
  }
  let error = null;
  for (const track of order) {
    if (track === selected) break;
    try {
      const path = await extractTrackAudio(track);
      const usable = path ? probeAudio(path) : null;
      if (path && usable !== false) {
        return { audio: { audioSourceTrack: track, audioFallback: true, audioWarning: `fallback-track-${track}` }, audioPath: path, candidates: rows, error };
      }
      if (usable === false || path) rows = rows.map((item) => trackId(item.track) === track ? { ...item, hasAudio: false } : item);
    } catch (caught) {
      error = String(caught?.message ?? caught).slice(-500);
    }
  }
  let audio = resolveAudioFallback(rows);
  // The selected video carries usable audio while the preferred track was
  // never probed: that is not a fallback and must not be shown as one.
  if (audio.audioFallback && audio.audioSourceTrack === selected) {
    const other = probeAudioCandidates(rows)[selected === '1' ? '2' : '1'];
    if (other.hasAudio !== false) audio = { audioSourceTrack: selected, audioFallback: false, audioWarning: null };
  }
  if (!audio.audioSourceTrack && selected === '0' && status('0').hasAudio === true) audio = { audioSourceTrack: '0', audioFallback: false, audioWarning: null };
  if (!audio.audioSourceTrack) {
    const present = AUDIO_ORDER.filter((track) => status(track).present);
    // "no-audio" only when every published track was confirmed silent.
    audio = { audioSourceTrack: null, audioFallback: false, audioWarning: present.length && present.every((track) => status(track).hasAudio === false) ? 'no-audio' : 'unknown' };
  }
  return { audio, audioPath: null, candidates: rows, error };
}
