import { app, BrowserWindow, session } from 'electron';
import { createServer } from 'node:http';
import assert from 'node:assert/strict';
import { lmsExpression, scanAllLmsPages } from '../../src/course/lms-page.js';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const profile = mkdtempSync(join(tmpdir(), 'xjtu-browser-'));
app.setPath('userData', profile);
app.commandLine.appendSwitch('remote-debugging-port', '19444');

const fixture = `<!doctype html><meta charset="utf-8"><div id="rows"></div><div class="pagination"></div><script>
let current = 3, count = 7, broken = false, courses = false;
function renderRows() {
 document.querySelector('#rows').innerHTML = courses
 ? '<a href="/course/'+(30000+current)+'/">Course '+current+'</a>'
 : '<div class="learning-activity" id="learning-activity-'+(1200000+current)+'"><a class="title">Lesson '+current+'</a></div>';
}
function renderControls() {
 document.querySelector('.pagination').innerHTML = '<button onclick="go(current-1)" '+(current===1?'disabled':'')+'>上一页</button>'
 + Array.from({length:Math.min(3,count)},(_,i)=>Math.min(Math.max(1,current-1),count-2)+i).map(n=>'<button class="'+(n===current?'active':'')+'" onclick="go('+n+')">'+n+'</button>').join('')
 + '<button onclick="go(current+1)" '+(current===count?'disabled':'')+'>下一页</button>';
}
function go(n) {
 if(n<1||n>count)return;
 current=n;renderControls(); // marker changes BEFORE old lesson rows disappear
 if(broken)return;
 setTimeout(()=>{document.querySelector('#rows').innerHTML='';},40);
 setTimeout(()=>{renderRows()},120);
}
function reset(start,total,isBroken,isCourses) {current=start;count=total;broken=isBroken;courses=isCourses;renderRows();renderControls();}
reset(3,7,false,false);
</script>`;

app.whenReady().then(async () => {
const server = createServer((_req, res) => { res.writeHead(200, { 'content-type': 'text/html' }); res.end(fixture); });
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const origin = `http://127.0.0.1:${server.address().port}`;
const win = new BrowserWindow({ show: false, webPreferences: { sandbox: true, contextIsolation: true, backgroundThrottling: false } });
const evaluate = (source) => win.webContents.executeJavaScript(source);
const options = { pollMs: 50, timeoutMs: 1500 };
try {
  await win.loadURL(`${origin}/course/32342/lesson#/`);
  const all = await scanAllLmsPages(evaluate, options);
  assert.deepEqual(all.lessons.map((x) => x.id), Array.from({ length: 7 }, (_, i) => String(1200001 + i)));
  assert.deepEqual(all.page.pages, [1, 2, 3, 4, 5, 6, 7]);
  assert.equal(all.page.complete, true);
  assert.equal(all.lessons[0].title, 'Lesson 1');
  assert.equal(all.lessons[0].url, `${origin}/course/32342/learning-activity#/1200001`);
  await evaluate('reset(1,2,true,false)');
  await assert.rejects(scanAllLmsPages(evaluate, { ...options, timeoutMs: 300 }), /加载超时/);
  await evaluate('reset(1,1,false,false)');
  assert.equal((await scanAllLmsPages(evaluate, options)).lessons.length, 1);
  await win.loadURL(`${origin}/user/courses#/`);
  await evaluate('reset(2,5,false,true)');
  const courses = await scanAllLmsPages(evaluate, options);
  assert.equal(courses.courses.length, 5);
  assert.equal(courses.courses[0].url, `${origin}/course/30001/lesson#/`);
  await win.loadURL(`${origin}/course/32342/learning-activity#/1291472`);
  assert.equal((await evaluate(lmsExpression())).lessonId, '1291472');
  // Exercise the actual batch CLI against Chromium without contacting the LMS.
  await session.defaultSession.protocol.handle('https', () => new Response(fixture, { headers: { 'content-type': 'text/html' } }));
  await win.loadURL('https://lms.xjtu.edu.cn/course/32342/lesson#/');
  const directory = await mkdtemp(join(tmpdir(), 'xjtu-batch-browser-'));
  const runBatch = (args) => new Promise((resolve, reject) => {
    const child = spawn(process.env.XJTU_TEST_NODE || 'node', ['--import', './scripts/fixtures/rename-exdev.mjs', 'bin/xjtu-course-batch.mjs', '--port', '19444', '--course', '32342', '--out', join(directory, 'out'), '--cache', join(directory, 'cache'), '--dry-run', ...args], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = ''; child.stdout.on('data', (chunk) => { output += chunk; }); child.stderr.on('data', (chunk) => { output += chunk; });
    child.on('error', reject); child.on('close', (code) => resolve({ code, output }));
  });
  try {
    const allBatch = await runBatch(['--all-pages']);
    assert.equal(allBatch.code, 0, allBatch.output);
    const state = JSON.parse(await readFile(join(directory, 'out', 'batch-state.json'), 'utf8'));
    assert.equal(Object.keys(state.lessons).length, 7);
    assert.ok(Object.values(state.lessons).every((lesson) => lesson.status === 'pending'));
    await win.loadURL('https://lms.xjtu.edu.cn/course/32342/learning-activity#/1291472');
    const singleBatch = await runBatch(['--lesson', '1291472', '--current-page']);
    assert.equal(singleBatch.code, 0, singleBatch.output);
    const singleState = JSON.parse(await readFile(join(directory, 'out', 'batch-state.json'), 'utf8'));
    assert.ok(Object.values(singleState.lessons).some((lesson) => lesson.lessonId === '1291472'));
  } finally { await rm(directory, { recursive: true, force: true }); }
} catch (error) {
  console.error(error.stack); process.exitCode = 1;
} finally {
  win.destroy(); await new Promise((resolve) => server.close(resolve));
  if (!process.exitCode) console.log('LMS_BROWSER_ACCEPTANCE_OK: middle-page rewind, condensed pagination, delayed DOM, stale-page rejection, one-page list, course pagination, activity URL');
  app.exit(process.exitCode || 0);
}

}).catch((error) => { console.error(error); app.exit(1); });
