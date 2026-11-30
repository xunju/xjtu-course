#!/usr/bin/env node

/**
 * Small standalone SenseVoice/Sherpa server used by the optional ASR component.
 *
 * The desktop app talks OpenAI's /v1/audio/transcriptions dialect. This server
 * keeps the local component independent from the main app and only depends on
 * the sherpa-onnx-node package plus the model files shipped with the component.
 */

import { createRequire } from 'node:module';
import { createServer } from 'node:http';
import { resolve } from 'node:path';

const require = createRequire(import.meta.url);
const sherpa = require('sherpa-onnx-node');

const args = process.argv.slice(2);
const value = (name, fallback = '') => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] ?? fallback : fallback;
};
const model = resolve(value('--model'));
const tokens = resolve(value('--tokens'));
const vad = resolve(value('--vad'));
const host = value('--host', '127.0.0.1');
const port = Number(value('--port', '8766'));
const threads = Math.max(1, Number(value('--threads', '2')) || 2);
const maxAudioBytes = Math.max(46, Number(value('--max-audio-bytes', String(8 * 1024 * 1024))) || 8 * 1024 * 1024);
const modelName = value('--model-name', 'sensevoice-local');
const languageDefault = value('--language', 'auto');

if (!model || !tokens || !vad || !Number.isInteger(port) || port < 1 || port > 65535) {
  console.error('usage: node local-sensevoice-server.mjs --model model.onnx --tokens tokens.txt --vad silero_vad.onnx [--port 8766]');
  process.exit(2);
}

const readUInt32 = (bytes, offset) => bytes.readUInt32LE(offset);
const readUInt16 = (bytes, offset) => bytes.readUInt16LE(offset);

function parseWav(buffer) {
  if (buffer.length < 44 || buffer.toString('ascii', 0, 4) !== 'RIFF' || buffer.toString('ascii', 8, 12) !== 'WAVE') {
    throw new Error('input is not a RIFF/WAVE file');
  }
  let offset = 12;
  let format = null;
  let data = null;
  while (offset + 8 <= buffer.length) {
    const id = buffer.toString('ascii', offset, offset + 4);
    const size = readUInt32(buffer, offset + 4);
    const start = offset + 8;
    const end = Math.min(buffer.length, start + size);
    if (id === 'fmt ' && end - start >= 16) {
      format = {
        codec: readUInt16(buffer, start),
        channels: readUInt16(buffer, start + 2),
        sampleRate: readUInt32(buffer, start + 4),
        bits: readUInt16(buffer, start + 14),
      };
    } else if (id === 'data') {
      data = buffer.subarray(start, end);
    }
    offset = start + size + (size % 2);
  }
  if (!format || !data) throw new Error('WAV has no fmt/data chunks');
  if (format.codec !== 1 || format.channels !== 1 || format.sampleRate !== 16000 || format.bits !== 16) {
    throw new Error('WAV must be PCM16, mono, 16 kHz');
  }
  const samples = new Float32Array(Math.floor(data.length / 2));
  for (let i = 0; i < samples.length; i++) samples[i] = data.readInt16LE(i * 2) / 32768;
  return { samples, seconds: samples.length / 16000 };
}

function field(body, boundary, name) {
  const marker = Buffer.from(`name="${name}"`, 'utf8');
  const at = body.indexOf(marker);
  if (at < 0) return '';
  const headerEnd = body.indexOf(Buffer.from('\r\n\r\n'), at);
  if (headerEnd < 0) return '';
  const start = headerEnd + 4;
  const end = body.indexOf(Buffer.from(`\r\n--${boundary}`), start);
  if (end < 0) return '';
  return body.toString('utf8', start, end).trim();
}

function filePart(body, boundary, name = 'file') {
  const marker = Buffer.from(`name="${name}"`, 'utf8');
  const at = body.indexOf(marker);
  if (at < 0) return null;
  const headerEnd = body.indexOf(Buffer.from('\r\n\r\n'), at);
  if (headerEnd < 0) return null;
  const start = headerEnd + 4;
  const end = body.indexOf(Buffer.from(`\r\n--${boundary}`), start);
  if (end < 0) return null;
  return body.subarray(start, end);
}

function readBody(request) {
  return new Promise((resolveBody, reject) => {
    const chunks = [];
    let total = 0;
    request.on('data', (chunk) => {
      total += chunk.length;
      if (total > maxAudioBytes * 2) {
        request.destroy(new Error('request body too large'));
        return;
      }
      chunks.push(chunk);
    });
    request.on('end', () => resolveBody(Buffer.concat(chunks)));
    request.on('error', reject);
  });
}

function transcriber() {
  const nativeConfig = {
    featConfig: { sampleRate: 16000, featureDim: 80 },
    modelConfig: {
      senseVoice: { model, language: 'auto', useInverseTextNormalization: 1 },
      tokens,
      numThreads: threads,
      provider: 'cpu',
      debug: 0,
    },
  };
  const recognizer = new sherpa.OfflineRecognizer(nativeConfig);
  const detector = new sherpa.Vad({
    sileroVad: {
      model: vad,
      threshold: 0.5,
      minSilenceDuration: 0.5,
      minSpeechDuration: 0.25,
      maxSpeechDuration: 30,
      windowSize: 512,
    },
    sampleRate: 16000,
    numThreads: threads,
    provider: 'cpu',
    debug: 0,
  }, 32);
  return (audio, language) => {
    const parsed = parseWav(audio);
    nativeConfig.modelConfig.senseVoice.language = language || languageDefault || 'auto';
    recognizer.setConfig(nativeConfig);
    detector.reset();
    const segments = [];
    const runReady = () => {
      while (!detector.isEmpty()) {
        const speech = detector.front(false);
        const stream = recognizer.createStream();
        stream.acceptWaveform({ sampleRate: 16000, samples: speech.samples });
        recognizer.decode(stream);
        const result = recognizer.getResult(stream);
        const text = String(result?.text ?? '').trim();
        if (text) {
          const start = Math.max(0, Number(speech.start) / 16000);
          const end = Math.min(parsed.seconds, start + speech.samples.length / 16000);
          segments.push({ start: +start.toFixed(3), end: +end.toFixed(3), text });
        }
        detector.pop();
      }
    };
    for (let offset = 0; offset < parsed.samples.length; offset += 512) {
      detector.acceptWaveform(parsed.samples.subarray(offset, offset + 512));
      runReady();
    }
    detector.flush();
    runReady();
    return {
      text: segments.map((segment) => segment.text).join(' ').trim(),
      model: modelName,
      language: language || languageDefault || 'auto',
      segments,
    };
  };
}

const transcribe = transcriber();
const server = createServer(async (request, response) => {
  const json = (status, value) => response.writeHead(status, { 'content-type': 'application/json; charset=utf-8' }).end(JSON.stringify(value));
  if (request.method === 'GET' && request.url === '/health') return json(200, { ok: true, model: modelName });
  if (request.method === 'GET' && request.url === '/v1/models') return json(200, { object: 'list', data: [{ id: modelName, object: 'model', owned_by: 'local' }] });
  if (request.method === 'POST' && request.url === '/shutdown') {
    json(200, { ok: true });
    setImmediate(() => server.close(() => process.exit(0)));
    return;
  }
  if (request.method !== 'POST' || request.url !== '/v1/audio/transcriptions') return json(404, { error: 'unknown endpoint' });
  try {
    const contentType = String(request.headers['content-type'] || '');
    const match = contentType.match(/boundary=(?:"([^"]+)"|([^;]+))/i);
    if (!match) return json(400, { error: 'multipart/form-data boundary is required' });
    const boundary = match[1] || match[2];
    const body = await readBody(request);
    const audio = filePart(body, boundary);
    if (!audio || audio.length < 46 || audio.length > maxAudioBytes) return json(400, { error: 'audio file is missing or too large' });
    const language = field(body, boundary, 'language') || languageDefault;
    return json(200, transcribe(audio, language));
  } catch (error) {
    return json(400, { error: String(error?.message ?? error) });
  }
});

server.listen(port, host, () => console.log(JSON.stringify({ ok: true, host, port, model: modelName })));
for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => server.close(() => process.exit(0)));

