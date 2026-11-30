/** Local audio probing/extraction shared by the batch runner and tests. */

import { spawn, spawnSync } from 'node:child_process';
import { mkdir, stat } from 'node:fs/promises';
import { dirname } from 'node:path';

/** true = has an audio stream, false = no audio stream, null = probe failed. */
export function probeLocalAudio(filePath, { ffprobe = process.env.FFPROBE || 'ffprobe' } = {}) {
  const result = spawnSync(ffprobe, ['-v', 'error', '-select_streams', 'a:0', '-show_entries', 'stream=codec_name', '-of', 'default=nw=1:nk=1', filePath], { encoding: 'utf8', windowsHide: true });
  if (result.error || result.status !== 0) return null;
  return Boolean(String(result.stdout || '').trim());
}

function runFfmpeg(ffmpeg, argv) {
  return new Promise((resolveRun, rejectRun) => {
    const child = spawn(ffmpeg, argv, { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '';
    child.stderr.on('data', (chunk) => { stderr += String(chunk); });
    child.on('error', rejectRun);
    child.on('close', (code) => code === 0 ? resolveRun() : rejectRun(new Error(`ffmpeg exited ${code}: ${stderr.slice(-600)}`)));
  });
}

/**
 * Extract the audio of a downloaded track.
 *
 * A track without any audio stream is returned as `{ path: videoPath,
 * hasAudio: false }` instead of throwing: ffmpeg cannot extract a missing
 * stream, and treating that error as "unknown" would hide the stable
 * `no-audio` state from the user when both tracks are silent.
 */
export async function extractAudioTrack(videoPath, audioPath, { ffmpeg = process.env.FFMPEG || 'ffmpeg', ffprobe = process.env.FFPROBE || 'ffprobe' } = {}) {
  const source = probeLocalAudio(videoPath, { ffprobe });
  if (source === false) return { path: videoPath, hasAudio: false };
  await mkdir(dirname(audioPath), { recursive: true });
  await runFfmpeg(ffmpeg, ['-y', '-v', 'error', '-i', videoPath, '-vn', '-acodec', 'aac', audioPath]);
  const info = await stat(audioPath).catch(() => null);
  if (!info?.isFile() || info.size < 128) return { path: null, hasAudio: null };
  return { path: audioPath, hasAudio: probeLocalAudio(audioPath, { ffprobe }) };
}
