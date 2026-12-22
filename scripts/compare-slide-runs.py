"""Alternate an untouched checkout and smart on the same authorized local MP4.

Times cover the CLI (scan, OCR and PDF including local transcript / summary
placeholders) and audit. Use score-lecture.py separately to check page content.
"""
import argparse
import hashlib
import json
import os
from pathlib import Path
from statistics import median
import subprocess
import sys
import time

from pypdf import PdfReader

ROOT = Path(__file__).resolve().parents[1]


def digest(path):
    with path.open('rb') as data:
        return hashlib.file_digest(data, 'sha256').hexdigest()


def snapshot(repo):
    sources = [*repo.glob('bin/course-*.mjs'), *repo.glob('src/course/*.js'),
               *repo.glob('src/course/*.py'), repo / 'src/ocr_bridge.py']
    return {str(path.relative_to(repo)): digest(path) for path in sorted(sources)}


def run(repo, video, out, mode, crop):
    out.mkdir()
    env = dict(os.environ, PYTHON=sys.executable, PYTHONUTF8='1', PYTHONIOENCODING='utf-8',
               DSH_HOME=str(out / 'home'), DSH_ASR_ENABLED='0', COURSE_SUMMARY_ENDPOINT='',
               XJTU_OCR_MAX_FRAMES='24', XJTU_WORKER_THREADS='2', OMP_NUM_THREADS='2',
               OPENBLAS_NUM_THREADS='2', MKL_NUM_THREADS='2')
    cmd = ['node', 'bin/course-ppt.mjs', str(video), '--out', str(out), '--ocr']
    if crop:
        cmd.extend(['--crop', crop])
    if mode == 'smart':
        cmd.extend(['--page-mode', mode])
    stages = {}
    start = time.perf_counter()
    with subprocess.Popen(cmd, cwd=repo, env=env, stdout=subprocess.PIPE, text=True, encoding='utf-8') as proc:
        for line in proc.stdout:
            if line.startswith('[pipeline-stage]'):
                _, stage, state = line.split()
                now = time.perf_counter()
                stages[stage] = now if state == 'running' else round(now - stages[stage], 3)
                print(mode, stage, state, flush=True)
        if proc.wait():
            raise subprocess.CalledProcessError(proc.returncode, cmd)
    subprocess.run(['node', 'bin/course-audit.mjs', str(out)], cwd=repo, env=env, check=True)
    wall = round(time.perf_counter() - start, 3)
    data = json.loads((out / 'scan/manifest-ocr.json').read_text(encoding='utf-8'))
    items = data['candidates']
    skipped = sum(bool(item.get('ocrSkipped')) for item in items)
    if (not items or skipped != max(0, len(items)-24) or any(item.get('ocrError') for item in items)):
        raise RuntimeError('OCR error or unexpected skip count')
    with (out / 'course.pdf').open('rb') as pdf:
        images = [hashlib.sha256(p.images[0].data).hexdigest() for p in PdfReader(pdf).pages]
    text = json.dumps([item['ocrText'] for item in items]).encode()
    return dict(mode=mode, wall=wall, stages=stages, candidates=len(items), skipped=skipped,
                pages=len(images), images=images, ocr=hashlib.sha256(text).hexdigest(),
                detectionInsetXYXY=data.get('detectionInsetXYXY'))


def compare(args):
    video, base, dest = args.video.resolve(), args.baseline.resolve(), args.out.resolve()
    if not video.is_file() or base == ROOT or args.rounds < 1:
        raise ValueError('need a local video, a separate baseline and at least one round')
    def git(*params):
        return subprocess.check_output(['git', '-C', str(base), *params], text=True).strip()
    if git('status', '--porcelain'):
        raise ValueError('baseline worktree must be clean')
    repos = {'baseline': base, 'smart': ROOT}
    def stamp():
        return {key: snapshot(repo) for key, repo in repos.items()}
    locked = stamp()
    checksum = digest(video)
    dest.mkdir(parents=True)
    records = {key: [] for key in repos}
    inputs = dict(baseline=git('rev-parse', 'HEAD'), source=checksum, crop=args.crop, files=locked)
    (dest / 'inputs.json').write_text(json.dumps(inputs, indent=2), encoding='utf-8')
    for i in range(args.rounds):
        order = list(repos)
        if (i + int(args.smart_first)) % 2:
            order.reverse()
        for mode in order:
            if stamp() != locked or digest(video) != checksum:
                raise RuntimeError('input or code changed during benchmark')
            folder = dest / f'{i}-{mode}'
            row = run(repos[mode], video, folder, mode, args.crop)
            if stamp() != locked or digest(video) != checksum:
                raise RuntimeError('input or code changed during benchmark')
            (folder / 'timing.json').write_text(json.dumps(row, indent=2), encoding='utf-8')
            prior = records[mode]
            if prior and any(prior[0][k] != row[k] for k in ('images', 'ocr')):
                raise RuntimeError(f'{mode}: inconsistent PDF images or OCR between rounds')
            prior.append(row)
            print(mode, i, row['wall'], 'seconds,', row['pages'], 'pages', flush=True)
    stats = {key: median(r['wall'] for r in rows) for key, rows in records.items()}
    stats['percentChange'] = round(100 * (stats['smart'] / stats['baseline'] - 1), 2)
    (dest / 'medians.json').write_text(json.dumps(stats, indent=2), encoding='utf-8')
    print(json.dumps(stats))


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('video', type=Path)
    parser.add_argument('--baseline', type=Path, required=True)
    parser.add_argument('--out', type=Path, required=True)
    parser.add_argument('--crop', help='Optional x,y,width,height; same region for both checkouts')
    parser.add_argument('--rounds', type=int, default=3)
    parser.add_argument('--smart-first', action='store_true')
    compare(parser.parse_args())
