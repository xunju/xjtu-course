"""Reproducible slide-quality check. Run with the same Python as course-ppt.

Generate a compressed MP4, run the actual CLI, and classify exported images by
localized pixel error, NOT timestamps or scanner scores. Never use a live LMS.
"""
import argparse
import json
import os
import subprocess
import sys
import tempfile
import time
from pathlib import Path

import cv2
import numpy as np
from pypdf import PdfReader

ROOT = Path(__file__).resolve().parents[1]


def fixture(path, width):
    height = width * 9 // 16
    fps = 20
    writer = cv2.VideoWriter(str(path), cv2.VideoWriter_fourcc(*'mp4v'), fps, (width, height))
    if not writer.isOpened():
        raise RuntimeError('MP4 encoder unavailable')
    refs, required, complete, critical = {}, [], [], []
    frame_no = 0

    def label(im, s, x, y, size=1.1, color=(20, 25, 32)):
        cv2.putText(im, s, (x, y), cv2.FONT_HERSHEY_SIMPLEX, size, color, 2, cv2.LINE_AA)
        return im

    def slide(title):
        im = np.full((720, 1280, 3), 250, np.uint8)
        cv2.rectangle(im, (0, 50), (1280, 146), (116, 63, 32), -1)
        return label(im, title, 115, 114, 1.45, (250, 250, 250))

    def write(im):
        nonlocal frame_no
        frame = cv2.resize(im, (width, height), interpolation=cv2.INTER_AREA)
        # Changing recorder overlay is outside the detection area.
        label(frame, f'00:{frame_no // fps:02d}', width - 124, 19, 0.5)
        writer.write(frame)
        frame_no += 1

    def hold(name, im, category='regular', frames=28):
        refs[name] = cv2.resize(im, (width, height), interpolation=cv2.INTER_AREA)
        if category != 'partial':
            required.append(name)
        if category == 'build':
            complete.append(name)
        if category == 'critical':
            critical.append(name)
        for _ in range(frames):
            write(im)

    a = slide('Progressive text')
    hold('title', a, 'partial')
    label(a, '1. Conservation of energy', 155, 220)
    hold('first-line', a, 'partial')
    label(a, '2. Local detail', 155, 320)
    hold('second-line', a, 'partial')
    b = a.copy()
    cv2.rectangle(b, (156, 414), (975, 592), (80, 110, 148), -1)
    label(b, 'E = mc^2', 250, 526, 1.8, (250, 250, 250))
    for i in range(1, 31):
        write(cv2.addWeighted(a, 1 - i/31, b, i/31, 0))
    hold('fade-final', b, 'build')
    for i in range(40):
        tmp = b.copy()
        cv2.circle(tmp, (160 + 19*i, 365), 8, (10, 10, 245), -1)
        write(tmp)
    for _ in range(22):
        write(b)
    a = slide('Worked example')
    label(a, 'The same layout, one digit changes:', 130, 242)
    for digit in ('3', '8', '6'):
        hold(f'digit-{digit}', label(a.copy(), f'k = {digit}', 682, 349, 0.92), 'critical')
    for i, step in enumerate(('2x + 6 = 10', '2x = 4', 'x = 2')):
        hold(f'proof-{i}', label(slide('Derivation'), step, 225, 358, 1.6), 'critical')
    pic = np.full_like(a, 250)
    cv2.circle(pic, (310, 340), 171, (172, 87, 40), -1)
    hold('figure-a', pic, 'partial')
    cv2.rectangle(pic, (625, 198), (1060, 490), (34, 178, 210), -1)
    hold('both-figures', pic, 'build')
    cv2.rectangle(pic, (625, 198), (1060, 490), (195, 65, 30), -1)
    hold('replaced-figure', pic, 'critical')
    for _ in range(15):
        write(np.zeros_like(a))
    c = label(slide('Annotation'), 'v = s / t', 140, 262)
    hold('before-note', c, 'partial')
    pts = np.array([[200, 393], [226, 415], [252, 370], [288, 434], [364, 319]], np.int32)
    cv2.polylines(c, [pts], False, (28, 40, 232), 4, cv2.LINE_AA)
    hold('handwriting', c, 'build')
    d = label(slide('Rapid page'), 'A short but real slide', 180, 290)
    hold('quick', d, 'critical', frames=10)
    e = np.full_like(a, (40, 49, 53))
    label(e, 'A dark background', 125, 161, 1.8, (240, 240, 240))
    hold('dark', e, 'partial')
    cv2.arrowedLine(e, (180, 364), (265, 364), (0, 212, 245), 4, tipLength=0.24)
    hold('dark-arrow', e, 'build')
    for _ in range(26):
        write(b)  # revisit
    f = label(slide('Final build'), 'No following scene cut', 155, 283)
    hold('last-partial', f, 'partial')
    hold('last', label(f, 'Q = 7', 935, 480, 0.74), 'build')
    writer.release()
    return refs, required, complete, critical


def local_error(image, ref):
    # Ignore only the timestamp band; preserve the rest of the exported frame.
    diff = cv2.absdiff(image[25:], ref[25:])
    return float(cv2.blur(cv2.cvtColor(diff, cv2.COLOR_BGR2GRAY), (12, 12)).max())


def benchmark(directory, repo, mode, width, ocr, interval):
    video = directory / 'test.mp4'
    refs, required, complete, critical = fixture(video, width)
    for name, ref in refs.items():
        # Every pair of reference states (including 3/8/6) must be distinguishable.
        for other, candidate in refs.items():
            if name >= other:
                continue
            if local_error(ref, candidate) <= 24:
                raise RuntimeError(f'ambiguous labels: {name} and {other}')
    out = directory / 'export'
    env = {**os.environ, 'PYTHON': sys.executable, 'DSH_HOME': str(directory / 'home'),
           'DSH_ASR_ENABLED': '0', 'COURSE_SUMMARY_ENDPOINT': '', 'XJTU_WORKER_THREADS': '2'}
    cmd = ['node', 'bin/course-ppt.mjs', str(video), '--out', str(out)]
    cmd.extend(['--interval', str(interval), '--threshold', '0.02' if interval == 0.1 else '0.03'])
    if mode != 'original':
        cmd.extend(['--page-mode', mode])
    if ocr:
        cmd.append('--ocr')
    start = time.perf_counter()
    subprocess.run(cmd, check=True, cwd=repo, env=env)
    subprocess.run(['node', 'bin/course-audit.mjs', str(out)], check=True, cwd=repo, env=env, stdout=subprocess.DEVNULL)
    course = json.loads((out / 'course.json').read_text(encoding='utf-8'))
    elapsed = time.perf_counter() - start
    if ocr:
        items = json.loads((out / 'scan' / 'manifest-ocr.json').read_text(encoding='utf8'))['candidates']
        if not items or any(p.get('ocrSkipped') or p.get('ocrError') for p in items):
            raise RuntimeError('unexpected OCR skip or error')
    found, rejected = [], []
    pdf = PdfReader(out / 'course.pdf')
    for chapter in course['chapters']:
        for page in chapter['pages']:
            # Classify the JPEG embedded in the PDF, not the source screenshot.
            images = pdf.pages[len(found)].images
            if len(images) != 1:
                raise RuntimeError('expected a single page image')
            image = cv2.imdecode(np.frombuffer(images[0].data, np.uint8), cv2.IMREAD_COLOR)
            if image is None:
                raise RuntimeError('unreadable exported image')
            score, name = min((local_error(image, ref), name) for name, ref in refs.items())
            found.append(name if score <= 24 else f'unknown:{page["firstSeen"]}:{score}')
            rejected.extend(page.get('alternatives', []))
    assert len(pdf.pages) == len(found) > 0
    for item in rejected:
        assert (out / item['image']).is_file()
    if mode == 'full':
        required = list(refs)
    missed = [name for name in required if name not in found]
    unknown = sum(name.startswith('unknown:') for name in found)
    extras = len(found) - unknown - len(set(found).intersection(required))
    order_ok = found == required
    report = dict(mode=mode, width=width, interval=interval, order_ok=order_ok, ocr=ocr, elapsed=round(elapsed, 3), pages=len(found),
                  required=len(required), missed=missed, complete=len(set(complete).intersection(found)),
                  builds=len(complete), critical=len(set(critical).intersection(found)), criticalTotal=len(critical),
                  extras=extras, unclassified=unknown, recoverable=len(rejected), labels=found)
    print(json.dumps(report), flush=True)
    (directory / 'result.json').write_text(json.dumps(report, indent=2), encoding='utf-8')
    return report


if __name__ == '__main__':
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument('--repo', type=Path, default=ROOT, help='Use a separate untouched checkout for the baseline')
    ap.add_argument('--mode', choices=('original', 'smart', 'full', 'legacy'), default='smart')
    ap.add_argument('--width', type=int, choices=(960, 1280, 1920), default=1280)
    ap.add_argument('--interval', type=float, choices=(0.1, 0.3, 1.0), default=0.3)
    ap.add_argument('--ocr', action='store_true')
    ap.add_argument('--out', type=Path, help='New directory for retaining evidence and results')
    ap.add_argument('--check', action='store_true')
    args = ap.parse_args()
    with tempfile.TemporaryDirectory() as tmp:
        path = args.out.resolve() if args.out else Path(tmp)
        if args.out:
            path.mkdir(parents=True)
        result = benchmark(path, args.repo.resolve(), args.mode, args.width, args.ocr, args.interval)
        if args.check and (not result['order_ok'] or (args.mode == 'smart' and result['recoverable'] != 7)):
            raise SystemExit('Slide quality regression')
