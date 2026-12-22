"""Optional Chinese slide/OCR test. Requires a CJK font and the OCR runtime."""
import argparse
import json
import os
from pathlib import Path
import subprocess
import sys

import cv2
import numpy as np
from PIL import Image, ImageDraw, ImageFont
from pypdf import PdfReader

ROOT = Path(__file__).resolve().parents[1]


def fixture(video, font):
    states = {}
    writer = cv2.VideoWriter(str(video), cv2.VideoWriter_fourcc(*'mp4v'), 20, (1280, 720))
    if not writer.isOpened():
        raise RuntimeError('cannot open MPEG4 encoder')

    def label(frame, x, y, text, size, fill='#141d32'):
        ImageDraw.Draw(frame).text((x, y), text, font=ImageFont.truetype(str(font), size), fill=fill)

    def base(title):
        frame = Image.new('RGB', (1280, 720), '#fafafa')
        ImageDraw.Draw(frame).rectangle((0, 56, 1279, 158), fill='#204072')
        label(frame, 109, 68, title, 45, 'white')
        return frame

    def hold(name, frame, phrases):
        im = cv2.cvtColor(np.asarray(frame), cv2.COLOR_RGB2BGR)
        states[name] = (im, phrases)
        for _ in range(30):
            writer.write(im)

    frame = base('离散时间信号与系统')
    words = ['离散时间信号与系统']
    hold('title', frame, words)
    label(frame, 125, 196, '第一步：确定采样周期', 37)
    words = words + ['确定采样周期']
    hold('first', frame, words)
    label(frame, 125, 293, '第二步：计算信号频率', 32)
    words = words + ['计算信号频率']
    hold('second', frame, words)
    drawing = ImageDraw.Draw(frame)
    drawing.line((195, 375, 195, 553, 1000, 553), fill='#395470', width=4)
    for i, value in enumerate((4, 7, 6, 2, 4, 7, 6, 2, 4, 7)):
        x, y = 239 + i * 74, 553 - 21 * value
        drawing.line((x, 553, x, y), width=5, fill='#27785f')
        drawing.ellipse((x-8, y-8, x+8, y+8), fill='#27785f')
    label(frame, 125, 610, '图一：离散采样示意图', 21)
    hold('chart', frame, words + ['离散采样示意图'])
    for symbol, number in [('', '2'), ('-', '2'), ('-', '3')]:
        frame = base('例题：判断系数的符号')
        label(frame, 125, 200, '请比较前后两次计算结果', 34)
        label(frame, 390, 348, 'x =', 49)
        if symbol:
            label(frame, 508, 348, symbol, 49)
        label(frame, 557, 348, number, 49)
        label(frame, 127, 605, '相同位置的微小变化也会改变结论', 19)
        hold('x=' + symbol + number, frame, ['判断系数的符号', '比较前后两次计算结果', '微小变化也会改变结论'])
    frame = base('课堂小结')
    label(frame, 107, 191, '稳定状态与信息完整性', 39)
    label(frame, 108, 300, '保留必要的推导过程', 30)
    label(frame, 108, 403, '不同字号的中文说明', 22)
    label(frame, 108, 615, '课后练习与参考答案', 16)
    hold('summary', frame, ['课堂小结', '稳定状态与信息完整性', '保留必要的推导过程', '不同字号的中文说明', '课后练习与参考答案'])
    writer.release()
    return states


def evaluate(out, refs, mode):
    manifest = json.loads((out / 'scan/manifest-ocr.json').read_text(encoding='utf-8'))
    items = manifest['candidates']
    if not items or any(c.get('ocrSkipped') or c.get('ocrError') for c in items):
        raise RuntimeError('OCR was skipped or failed')
    pages = [p for c in json.loads((out / 'course.json').read_text(encoding='utf-8'))['chapters'] for p in c['pages']]
    required = list(refs) if mode == 'full' else list(refs)[3:]
    result = []
    for page, entry in zip(PdfReader(out / 'course.pdf').pages, pages, strict=True):
        image = cv2.imdecode(np.frombuffer(page.images[0].data, np.uint8), cv2.IMREAD_COLOR)
        def distance(ref):
            return int(cv2.blur(cv2.cvtColor(cv2.absdiff(image, ref), cv2.COLOR_BGR2GRAY), (12, 12)).max())
        error, name = min((distance(ref), key) for key, (ref, _) in refs.items())
        text = ''.join(entry.get('ocrText', '').split())
        result.append(dict(state=name if error <= 24 else 'unknown', error=error, text=text,
                           phrases=len(refs[name][1]), missing=[word for word in refs[name][1] if word not in text]))
    labels = [r['state'] for r in result]
    return dict(mode=mode, order_ok=labels == required, required=len(required), hits=len(set(required).intersection(labels)),
                found=labels, phraseTotal=sum(r['phrases'] for r in result),
                phraseMissed=sum(len(r['missing']) for r in result),
                missingFormulas=[r['state'] for r in result if r['state'].startswith('x=') and r['state'] not in r['text']],
                details=result)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--font', type=Path, default=ROOT / 'runtime/fonts/NotoSansCJKsc-Regular.otf')
    parser.add_argument('--baseline', type=Path)
    parser.add_argument('--out', type=Path, required=True)
    parser.add_argument('--full', action='store_true')
    args = parser.parse_args()
    dest = args.out.resolve()
    dest.mkdir(parents=True)
    video = dest / '信号与系统.mp4'
    states = fixture(video, args.font)
    cases = [('original', args.baseline)] if args.baseline else []
    cases.append(('smart', ROOT))
    if args.full:
        cases.append(('full', ROOT))
    passed = True
    for mode, repo in cases:
        out = dest / mode
        args_cli = ['node', 'bin/course-ppt.mjs', str(video), '--out', str(out), '--ocr']
        if mode != 'original':
            args_cli += ['--page-mode', mode]
        env = dict(os.environ, PYTHON=sys.executable, DSH_HOME=str(dest / 'home'), DSH_ASR_ENABLED='0',
                   COURSE_SUMMARY_ENDPOINT='', XJTU_WORKER_THREADS='2', XJTU_OCR_MAX_FRAMES='24')
        subprocess.run(args_cli, cwd=repo, env=env, check=True)
        subprocess.run(['node', 'bin/course-audit.mjs', str(out)], cwd=repo, env=env, check=True)
        report = evaluate(out, states, mode)
        (out / 'score.json').write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding='utf-8')
        print(json.dumps(report, ensure_ascii=False), flush=True)
        if mode != 'original' and (not report['order_ok'] or report['phraseMissed'] or report['missingFormulas']):
            passed = False
    if not passed:
        raise SystemExit('Chinese slide image or OCR regression')
