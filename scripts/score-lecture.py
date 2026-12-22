"""Check exported PDF page contents against independently labelled lecture footage.

The label file maps recording names to crop (x,y,width,height), stable state
starts in seconds, optional partial states, build endpoints, and critical edits.
Use the MP4 for references, never the scanner timestamps or chosen screenshots.
"""
import argparse
import hashlib
import json
from pathlib import Path

import cv2
import numpy as np
from pypdf import PdfReader


def distance(a, b):
    # Max local error, not a frame average: a changed character matters.
    delta = cv2.cvtColor(cv2.absdiff(a, b), cv2.COLOR_BGR2GRAY)
    return int(cv2.blur(delta, (12, 12)).max())


def references(video, spec, crop):
    cap = cv2.VideoCapture(str(video))
    try:
        duration = cap.get(cv2.CAP_PROP_FRAME_COUNT) / cap.get(cv2.CAP_PROP_FPS)
        starts = spec['starts']
        if not starts or starts != sorted(set(starts)) or not 0 <= starts[0] <= starts[-1] < duration:
            raise ValueError('invalid stable state boundaries')
        refs = {}
        for start, end in zip(starts, starts[1:] + [duration]):
            cap.set(cv2.CAP_PROP_POS_MSEC, (start + end) * 500)
            ok, im = cap.read()
            if not ok:
                raise ValueError(f'unreadable reference at {start}')
            refs[start] = crop(im)
        return refs
    finally:
        cap.release()


def score(video, spec, pdf, full, contact):
    x, y, w, h = map(int, spec['crop'].split(','))

    def crop(im):
        if im is None or im.shape[0] < y + h or im.shape[1] < x + w:
            raise ValueError('image smaller than the labelled slide area')
        return im[y:y+h, x:x+w].copy()

    refs = references(video, spec, crop)
    required = [t for t in refs if full or t not in spec['partial']]
    if not set(spec['partial']) <= refs.keys() or not set(spec['builds'] + spec['critical']) <= set(required):
        raise ValueError('labels do not correspond to stable states')
    separation = min((distance(refs[a], refs[b]) for a in refs for b in refs if a < b), default=255)
    if separation <= 24:
        raise ValueError(f'cannot distinguish all states (minimum distance {separation})')
    pages, tiles = [], []
    for idx, page in enumerate(PdfReader(pdf).pages, 1):
        images = page.images
        if len(images) != 1:
            raise ValueError(f'expected one slide on page {idx}')
        image = crop(cv2.imdecode(np.frombuffer(images[0].data, np.uint8), cv2.IMREAD_COLOR))
        matches = sorted((distance(image, ref), t) for t, ref in refs.items())
        err, label = matches[0]
        confident = err <= 24 and (len(matches) == 1 or matches[1][0] > 24)
        pages.append(dict(page=idx, match=label if confident else None, nearest=label, error=err))
        if contact:
            pair = np.hstack([cv2.resize(im, (308, 182), interpolation=cv2.INTER_AREA) for im in (refs[label], image)])
            tile = cv2.copyMakeBorder(pair, 22, 0, 0, 0, cv2.BORDER_CONSTANT)
            text = f'Video {label}s                       PDF {idx}    error={err}'
            cv2.putText(tile, text, (6, 16), 0, 0.54, (75, 225, 135) if confident else (0, 140, 255), 1, cv2.LINE_AA)
            tiles.append(tile)
    if contact and tiles:
        if len(tiles) % 2:
            tiles.append(np.zeros_like(tiles[0]))
        sheet = np.vstack([np.hstack(tiles[i:i+2]) for i in range(0, len(tiles), 2)])
        contact.write_bytes(cv2.imencode('.jpg', sheet, [cv2.IMWRITE_JPEG_QUALITY, 95])[1].tobytes())
    labels = [p['match'] for p in pages]
    unknown = labels.count(None)
    hits = len(set(labels).intersection(required))
    return dict(sha256=hashlib.sha256(video.read_bytes()).hexdigest(), minSeparation=separation,
                hits=hits, required=len(required), missed=[n for n in required if n not in labels],
                builds=len(spec['builds']), complete=len(set(spec['builds']).intersection(labels)),
                criticalTotal=len(spec['critical']), critical=len(set(spec['critical']).intersection(labels)),
                pages=len(labels), extras=len(labels)-unknown-hits, unclassified=unknown,
                order_ok=labels == required, matches=pages)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('video', type=Path)
    parser.add_argument('pdf', type=Path)
    parser.add_argument('labels', type=Path)
    parser.add_argument('name')
    parser.add_argument('--contact', type=Path)
    parser.add_argument('--full', action='store_true')
    parser.add_argument('--check', action='store_true')
    args = parser.parse_args()
    if callable(getattr(cv2, 'setNumThreads', None)):
        cv2.setNumThreads(1)
    meta = json.loads(args.labels.read_text(encoding='utf-8'))[args.name]
    result = score(args.video, meta, args.pdf, args.full, args.contact)
    if meta.get('sha256') and meta['sha256'] != result['sha256']:
        raise SystemExit('Input MP4 does not match the labelled recording')
    print(json.dumps(result))
    if args.check and not result['order_ok']:
        raise SystemExit('Exported images do not match the required sequence')
