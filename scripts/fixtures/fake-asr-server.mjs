// Test fixture: minimal OpenAI-compatible ASR server with /health and /shutdown.
import { createServer } from 'node:http';
const port = Number(process.argv[process.argv.indexOf('--port') + 1]);
const server = createServer(async (req, res) => {
  if (req.url.endsWith('/health')) { res.writeHead(200); res.end('ok'); return; }
  if (req.url.endsWith('/shutdown')) { res.writeHead(200); res.end('bye'); setTimeout(() => process.exit(0), 50); return; }
  if (req.url.endsWith('/audio/transcriptions')) { for await (const _ of req); res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ text: '老师讲解：动作电位由钠离子内流引起', segments: [{ start: 0, end: 2, text: '老师讲解：动作电位由钠离子内流引起' }] })); return; }
  res.writeHead(404); res.end();
});
server.listen(port, '127.0.0.1');
