"""Check that an OCR budget limits recognition, not the number of PDF pages."""
import argparse
import json
import os
from pathlib import Path
import subprocess
import sys

import cv2
import numpy as np
from pypdf import PdfReader

ROOT = Path(__file__).resolve().parents[1]


def make_video(path):
    writer = cv2.VideoWriter(str(path), cv2.VideoWriter_fourcc(*'mp4v'), 10, (960, 540))
    if not writer.isOpened():
        raise RuntimeError('MP4 encoder unavailable')
    references = []
    try:
        for number in range(100, 140):
            image = np.full((540, 960, 3), 250, np.uint8)
            cv2.putText(image, 'Lecture : formulas', (100, 112), 0, 1.6, (92, 46, 24), 3, cv2.LINE_AA)
            cv2.putText(image, f'x = {number}', (261, 264), 0, 1.5, (16, 24, 37), 3, cv2.LINE_AA)
            for _ in range(12):
                writer.write(image)
            cv2.putText(image, 'Example and method', (96, 415), 0, 1.2, (66, 29, 37), 2, cv2.LINE_AA)
            for _ in range(12):
                writer.write(image)
            references.append(image)
    finally:
        writer.release()
    return references


def check(folder):
    folder.mkdir(parents=True)
    video, out = folder / 'many.mp4', folder / 'result'
    refs = make_video(video)
    env = dict(os.environ, PYTHON=sys.executable, DSH_HOME=str(folder / 'home'), DSH_ASR_ENABLED='0',
               COURSE_SUMMARY_ENDPOINT='', XJTU_WORKER_THREADS='2', XJTU_OCR_MAX_FRAMES='24')
    subprocess.run(['node', 'bin/course-ppt.mjs', video, '--out', out, '--page-mode', 'smart', '--ocr'],
                   cwd=ROOT, check=True, env=env)
    subprocess.run(['node', 'bin/course-audit.mjs', out], cwd=ROOT, check=True, env=env)
    items = json.loads((out / 'scan/manifest-ocr.json').read_text(encoding='utf-8'))['candidates']
    pages = PdfReader(out / 'course.pdf').pages
    skipped = sum(bool(c.get('ocrSkipped')) for c in items)
    if len(pages) != len(refs) or len(items) != len(refs) or skipped != len(refs) - 24:
        raise RuntimeError(f'unexpected page / OCR count: {len(pages)} pages, {len(items)} candidates, {skipped} skipped')
    errors = []
    for n, (page, frame, item) in enumerate(zip(pages, refs, items, strict=True), 1):
        if item.get('ocrError') or (not item.get('ocrSkipped') and not item.get('ocrText')):
            raise RuntimeError(f'failed recognition on page {n}')
        if len(item.get('alternatives', [])) != 1:
            raise RuntimeError(f'missing intermediate state on page {n}')
        data = page['/Resources']['/XObject']['/Image'].get_data()
        actual = cv2.imdecode(np.frombuffer(data, np.uint8), cv2.IMREAD_COLOR)
        diff = cv2.cvtColor(cv2.absdiff(actual, frame), cv2.COLOR_BGR2GRAY)
        errors.append(int(cv2.blur(diff, (12, 12)).max()))
    if max(errors) > 24:
        raise RuntimeError(f'wrong image content or order, per-page errors: {errors}')
    print(json.dumps(dict(pages=len(pages), recognized=len(items)-skipped, skipped=skipped,
                          recoverable=sum(len(c['alternatives']) for c in items), maxError=max(errors))))


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--out', required=True, type=Path, help='New directory for evidence')
    check(parser.parse_args().out.resolve())
