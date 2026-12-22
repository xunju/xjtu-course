import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));

export async function stopDesktopTestServer(child) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise((resolve) => child.once('exit', resolve));
  child.kill();
  await exited;
}

export async function startDesktopTestServer(args, nodeArgs = [], env = process.env) {
  const child = spawn(process.execPath, [...nodeArgs, 'bin/xjtu-extension-server.mjs', '--port', '0', ...args], {
    cwd: root, env, windowsHide: true,
    stdio: args.includes('--desktop') ? ['ignore', 'pipe', 'pipe', 'ipc'] : ['ignore', 'pipe', 'pipe'],
  });
  const lines = createInterface({ input: child.stdout });
  let stderr = '';
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (text) => { stderr = (stderr + text).slice(-8000); });
  let timer;
  try {
    const port = await new Promise((resolve, reject) => {
      timer = setTimeout(() => reject(new Error(`Local test server did not report readiness: ${stderr}`)), 60000);
      child.once('error', reject);
      child.once('close', (code, signal) => reject(new Error(`Local test server exited (${code ?? signal}): ${stderr}`)));
      lines.on('line', (line) => {
        try {
          const ready = JSON.parse(line);
          if (ready.service === 'xjtu-extension-server' && ready.port > 0) resolve(ready.port);
        } catch { /* ignore any unrelated log lines */ }
      });
    });
    return { child, port };
  } catch (error) {
    if (child.pid) await stopDesktopTestServer(child);
    throw error;
  } finally {
    clearTimeout(timer);
    lines.close();
  }
}
