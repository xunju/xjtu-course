// Even asynchronous spawn can block while Windows creates a process. Run
// each tool off the HTTP thread and do not open pipes: a concurrent tool
// can keep them open after this one has already exited. We only need its code.
import { spawn } from 'node:child_process';
import { parentPort, workerData } from 'node:worker_threads';

const { file, arg } = workerData;
function failed(error) {
  parentPort.postMessage(error.code === 'ENOENT' ? 'missing' : 'failed');
}
try {
  const child = spawn(file, [arg], { windowsHide: true, stdio: 'ignore' });
  child.once('error', failed);
  child.once('exit', (code) => parentPort.postMessage(code === 0 ? 'ready' : 'failed'));
  parentPort.once('message', () => child.kill());
  parentPort.unref();
} catch (error) {
  // Windows may reject an invalid executable synchronously (e.g. EINVAL).
  failed(error);
}
