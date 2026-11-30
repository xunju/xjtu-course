import { access, readdir } from 'node:fs/promises';
import { join, delimiter } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const root = fileURLToPath(new URL('..', import.meta.url));
const runtime = join(root, 'runtime');
const run = promisify(execFile);
async function binary(choices) {
  for (const file of choices) {
    const path = join(runtime, file);
    if (await access(path).then(() => true, () => false)) return path;
  }
  throw new Error(`runtime/ 缺少 ${choices.join(' 或 ')}`);
}
try {
  const windows = process.platform === 'win32';
  const node = await binary(windows ? ['node.exe'] : ['bin/node']);
  const python = await binary(windows ? ['python-base/python.exe', 'python.exe'] : ['bin/python3']);
  const ffmpeg = await binary(windows ? ['ffmpeg/bin/ffmpeg.exe', 'ffmpeg.exe'] : ['bin/ffmpeg']);
  const ffprobe = await binary(windows ? ['ffmpeg/bin/ffprobe.exe', 'ffprobe.exe'] : ['bin/ffprobe']);
  if (windows) {
    await binary(['fonts/NotoSansCJKsc-Regular.otf']);
    await binary(['fonts/NotoSansCJK-OFL.txt']);
  }
  const env = { ...process.env, PYTHONHOME: join(runtime, 'python-base'), PYTHONPATH: join(runtime, 'python-packages'), PYTHONNOUSERSITE: '1', PYTHONIOENCODING: 'utf-8', PATH: [join(runtime, 'python-base'), join(runtime, 'ffmpeg/bin'), join(process.env.SystemRoot || '/usr', windows ? 'System32' : 'bin')].join(delimiter) };
  delete env.VIRTUAL_ENV;
  env.XJTU_WORKER_THREADS = '2';
  for (const [command, args] of [[node, ['--version']], [ffmpeg, ['-version']], [ffprobe, ['-version']]]) {
    const { stdout } = await run(command, args, { env, timeout: 15000, windowsHide: true });
    console.log(stdout.split(/\r?\n/)[0]);
  }
  await run(node, ['-e', "const tls = require('node:tls'); if (!tls.getCACertificates || !tls.setDefaultCACertificates) throw new Error('Bundled Node.js lacks system certificate APIs')"], { env, timeout: 15000, windowsHide: true });
  const { stdout } = await run(python, ['-s', '-c', `import sys, pathlib, ctypes, ssl, sqlite3, bz2, lzma, cv2, numpy, PIL, onnxruntime, rapidocr, pypdf
from rapidocr import RapidOCR
models = list((pathlib.Path(rapidocr.__file__).parent / 'models').glob('*.onnx'))
assert len(models) >= 3, 'OCR models missing'
sys.path.insert(0, ${JSON.stringify(join(root, 'src'))})
from ocr_bridge import _make, _run, _rows
if sys.platform == 'win32':
    from course.summary_pdf import find_font
    font = find_font(23)
    assert pathlib.Path(font.path).name == 'NotoSansCJKsc-Regular.otf', 'portable Chinese PDF font not loaded'
    assert bytes(font.getmask('课')) != bytes(font.getmask('程')), 'Chinese glyphs were not loaded'
engine = _make(RapidOCR, 'rapidocr')
assert engine.cfg.EngineConfig.onnxruntime.intra_op_num_threads == 2, 'worker OCR thread limit missing'
assert engine.cfg.EngineConfig.onnxruntime.inter_op_num_threads == 1, 'worker OCR inter-op limit missing'
image = numpy.full((120, 500, 3), 255, dtype=numpy.uint8)
cv2.putText(image, 'COURSE PDF 123', (12, 78), cv2.FONT_HERSHEY_SIMPLEX, 1.5, (0, 0, 0), 3)
rows = _rows(_run(engine, 'rapidocr', image))
assert any('123' in text for _, text, _ in rows), 'OCR inference did not recognize the test text'
assert all(str(pathlib.Path(p).resolve()).startswith(str(pathlib.Path(${JSON.stringify(runtime)}).resolve())) for p in [sys.executable, cv2.__file__, numpy.__file__, PIL.__file__, onnxruntime.__file__, rapidocr.__file__, pypdf.__file__]), 'runtime imports escaped bundle'
print('RUNTIME_OCR_OK: rapidocr, %s models' % len(models))`], { env, timeout: 90000, windowsHide: true, maxBuffer: 1000000 });
  if (!stdout.split(/\r?\n/).some((line) => /^RUNTIME_OCR_OK: /.test(line))) throw new Error(`OCR 未产生成功标记：${stdout.trim()}`);
  console.log(stdout.trim());
  console.log(`runtime ready (${(await readdir(runtime)).length} top-level entries; isolated binary and OCR inference checks passed)`);
} catch (error) {
  console.error(`运行时验收失败：${error.stderr || error.message}`);
  process.exitCode = 1;
}
