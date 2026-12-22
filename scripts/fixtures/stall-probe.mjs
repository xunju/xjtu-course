// Hold the synchronous part of launching one version check until the test
// has read /health and /v1/jobs. The guard prevents a deadlocked test run.
import childProcess from 'node:child_process';
import { existsSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';

const original = childProcess.spawn;
childProcess.spawn = (file, args, ...rest) => {
  if (file === process.env.FFPROBE && args[0] === '-version') {
    if (rest[0].stdio !== 'ignore') throw new Error('Probe must not wait on shared pipes');
    const marker = process.env.PROBE_MARKER;
    writeFileSync(marker, 'waiting');
    const pause = new Int32Array(new SharedArrayBuffer(4));
    const deadline = Date.now() + 20_000;
    while (!existsSync(`${marker}.resume`) && Date.now() < deadline) Atomics.wait(pause, 0, 0, 25);
  }
  return original(file, args, ...rest);
};
syncBuiltinESMExports();
