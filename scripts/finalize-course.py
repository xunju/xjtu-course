"""Verify cached recordings and export one uncropped PDF per expected lesson.

This intentionally preserves every detected candidate, including candidates
whose OCR was skipped. It never changes the batch state or deletes old output.
"""
from __future__ import annotations

import argparse
import hashlib
import io
import json
import os
import re
import subprocess
import tempfile
import time
import sys
import zipfile
from pathlib import Path

from PIL import Image, ImageDraw
from pypdf import PdfReader, PdfWriter
from pypdf.generic import DictionaryObject, NameObject, NumberObject, DecodedStreamObject

sys.stdout.reconfigure(encoding='utf-8')


def atomic_json(path, value):
    temporary = path.with_suffix(path.suffix + '.tmp')
    temporary.write_text(json.dumps(value, ensure_ascii=False, indent=2), encoding='utf-8')
    os.replace(temporary, path)


def write_image_pdf(images, output):
    """Embed original JPEG streams without decoding all pages into RGB RAM."""
    writer = PdfWriter()
    for path in images:
        content = path.read_bytes()
        with Image.open(io.BytesIO(content)) as source:
            width, height = source.size
            source.verify()
        page = writer.add_blank_page(width=width, height=height)
        picture = DecodedStreamObject()
        picture.set_data(content)
        picture.update({NameObject('/Type'): NameObject('/XObject'), NameObject('/Subtype'): NameObject('/Image'),
                        NameObject('/Width'): NumberObject(width), NameObject('/Height'): NumberObject(height),
                        NameObject('/ColorSpace'): NameObject('/DeviceRGB'), NameObject('/BitsPerComponent'): NumberObject(8),
                        NameObject('/Filter'): NameObject('/DCTDecode')})
        page[NameObject('/Resources')] = DictionaryObject({NameObject('/XObject'): DictionaryObject({NameObject('/Image'): writer._add_object(picture)})})
        stream = DecodedStreamObject()
        stream.set_data(f'q {width} 0 0 {height} 0 0 cm /Image Do Q'.encode('ascii'))
        page[NameObject('/Contents')] = writer._add_object(stream)
    if not images:
        raise RuntimeError('no candidate pages to export')
    temporary = output.with_suffix('.pdf.tmp')
    try:
        with temporary.open('wb') as target:
            writer.write(target)
        if len(PdfReader(temporary).pages) != len(images):
            raise RuntimeError('written PDF page count does not match the candidates')
        os.replace(temporary, output)
    finally:
        writer.close()
        temporary.unlink(missing_ok=True)


def extract_and_verify(video, manifest, directory, hwaccel=None):
    interval = float(manifest['interval'])
    candidates = manifest['candidates']
    indexes = [round(float(candidate['time']) / interval) for candidate in candidates]
    if not indexes or len(set(indexes)) != len(indexes) or indexes != sorted(indexes):
        raise RuntimeError('invalid candidate timestamps')
    select = '+'.join(f'eq(n,{index})' for index in indexes)
    decoding = ['-hwaccel', 'd3d11va', '-hwaccel_output_format', 'd3d11'] if hwaccel == 'd3d11va' else []
    filters = f"fps=1/{interval:.9f},select='{select}'" + (',hwdownload,format=nv12' if decoding else '')
    command = ['ffmpeg', '-hide_banner', '-loglevel', 'error', '-xerror', '-threads', '2', *decoding, '-i', str(video),
               '-vf', filters, '-fps_mode', 'vfr', '-an', '-threads', '2',
               '-c:v', 'mjpeg', '-q:v', '2', '-f', 'image2pipe', 'pipe:1']
    directory.mkdir(parents=True, exist_ok=True)
    pages = []
    buffer = bytearray()
    with tempfile.TemporaryFile() as errors:
        process = subprocess.Popen(command, stdout=subprocess.PIPE, stderr=errors, creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0))
        try:
            while True:
                chunk = process.stdout.read(65536)
                if not chunk:
                    break
                buffer.extend(chunk)
                while True:
                    start = buffer.find(b'\xff\xd8')
                    end = buffer.find(b'\xff\xd9', max(0, start) + 2)
                    if start < 0 or end < 0:
                        break
                    payload = bytes(buffer[start:end + 2])
                    del buffer[:end + 2]
                    page = directory / f'{len(pages)+1:04d}.jpg'
                    page.write_bytes(payload)
                    pages.append(page)
            code = process.wait()
            if code:
                errors.seek(0)
                raise RuntimeError('video decode failed: ' + errors.read().decode('utf-8', errors='replace')[-1200:])
        finally:
            if process.poll() is None:
                process.kill()
                process.wait()
            process.stdout.close()
    if len(pages) != len(candidates):
        raise RuntimeError(f'candidate restoration mismatch: {len(candidates)} expected, {len(pages)} restored')
    return pages


def render_samples(pdf, pages, directory):
    directory.mkdir(parents=True, exist_ok=True)
    rendered = []
    for number in sorted({1, pages // 2 + 1, pages}):
        prefix = directory / f'page-{number:04d}'
        subprocess.run(['pdftoppm', '-f', str(number), '-l', str(number), '-scale-to', '1000', '-singlefile', '-png', str(pdf), str(prefix)], check=True, capture_output=True)
        image = prefix.with_suffix('.png')
        with Image.open(image) as source:
            source.verify()
        rendered.append(str(image))
    return rendered


def export_lesson(lesson, number, output, hwaccel=None):
    root = Path(lesson['out'])
    manifest_path = root / 'scan' / 'manifest.json'
    manifest_bytes = manifest_path.read_bytes()
    manifest = json.loads(manifest_bytes)
    video = Path(manifest['source'])
    actual_bytes = video.stat().st_size
    if actual_bytes <= 0 or actual_bytes != lesson.get('videoBytes'):
        raise RuntimeError('cached video size does not match completed download')
    info = json.loads(subprocess.check_output(['ffprobe', '-v', 'error', '-show_entries', 'format=duration:stream=index,codec_type,width,height,duration', '-of', 'json', str(video)], text=True, encoding='utf-8'))
    duration = float(info['format']['duration'])
    if duration <= 0 or abs(duration - float(manifest['duration'])) > max(2, duration * .001):
        raise RuntimeError('video duration does not match the scanned recording')
    evidence = output / '核验资料' / str(lesson['lessonId'])
    pages = extract_and_verify(video, manifest, evidence / '完整画面', hwaccel)
    title = lesson['title'].replace('\n', ' ')
    match = re.search(r'(20\d\d-\d\d-\d\d)\s+(\d\d):(\d\d)', title)
    label = f'{match[1]}_{match[2]}-{match[3]}' if match else str(lesson['lessonId'])
    pdf = output / f'{number:02d}_计算神经工程_{label}.pdf'
    write_image_pdf(pages, pdf)
    renders = render_samples(pdf, len(pages), evidence / 'PDF渲染')
    row = {'lessonId': str(lesson['lessonId']), 'number': number, 'title': title, 'pdf': str(pdf),
           'pages': len(pages), 'candidatePages': len(manifest['candidates']), 'videoBytes': actual_bytes,
           'videoDuration': duration, 'sourceSize': manifest['sourceSize'], 'exportCrop': [0, 0, *manifest['sourceSize']],
           'fullDecodeVerified': True, 'pdfRenderedSamples': renders,
           'decoder': hwaccel or 'software',
           'scanManifestSha256': hashlib.sha256(manifest_bytes).hexdigest(),
           'pdfSha256': hashlib.sha256(pdf.read_bytes()).hexdigest(),
           'candidateTimes': [candidate['time'] for candidate in manifest['candidates']],
           'retainsEveryCandidate': True}
    atomic_json(evidence / 'lesson-verification.json', row)
    return row


def contact_sheets(rows, output):
    for offset in range(0, len(rows), 5):
        subset = rows[offset:offset+5]
        sheet = Image.new('RGB', (1500, len(subset) * 320), '#edf0f4')
        draw = ImageDraw.Draw(sheet)
        for i, row in enumerate(subset):
            draw.text((8, i*320+5), f"Lesson {row['number']:02d} ({row['lessonId']}) | {row['pages']} pages | {row['videoDuration']:.1f} sec | full frame", fill='black')
            for j, path in enumerate(row['pdfRenderedSamples']):
                with Image.open(path) as source:
                    image = source.convert('RGB')
                    image.thumbnail((494, 286))
                    sheet.paste(image, (j*500+3, i*320+27))
        sheet.save(output / '核验资料' / f'contact-{offset//5+1:02d}.jpg', quality=92)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('state', type=Path)
    parser.add_argument('--course', required=True)
    parser.add_argument('--expected-ids', required=True)
    parser.add_argument('--sampling-key', required=True)
    parser.add_argument('--out', type=Path, required=True)
    parser.add_argument('--watch', action='store_true')
    parser.add_argument('--hwaccel', choices=['d3d11va'])
    args = parser.parse_args()
    expected = args.expected_ids.split(',')
    if len(expected) != len(set(expected)):
        parser.error('duplicate expected lesson IDs')
    args.out.mkdir(parents=True, exist_ok=True)
    report_path = args.out / '验收记录.json'
    saved = json.loads(report_path.read_text(encoding='utf-8')) if report_path.exists() else {}
    rows = {row['lessonId']: row for row in saved.get('lessons', []) if row['lessonId'] in expected
            and Path(row['pdf']).is_file()
            and hashlib.sha256(Path(row['pdf']).read_bytes()).hexdigest() == row.get('pdfSha256')}
    failures = {}
    while True:
        state = json.loads(args.state.read_text(encoding='utf-8-sig'))
        for index, lesson_id in enumerate(expected, 1):
            if lesson_id in rows and Path(rows[lesson_id]['pdf']).is_file():
                continue
            lesson = state['lessons'].get(f'{args.course}/{lesson_id}/{args.sampling_key}')
            if not lesson or lesson.get('status') != 'completed':
                continue
            print(f'[verify-start] {index}/{len(expected)} lesson {lesson_id}', flush=True)
            try:
                rows[lesson_id] = export_lesson(lesson, index, args.out, args.hwaccel)
                failures.pop(lesson_id, None)
                print(f"[verified] {index}/{len(expected)} lesson {lesson_id}: {rows[lesson_id]['pages']} pages", flush=True)
            except Exception as error:
                failures[lesson_id] = str(error)
                print(f'[verify-failed] {lesson_id}: {error}', flush=True)
            atomic_json(report_path, {'courseId': args.course, 'expectedLessonIds': expected, 'status': 'incomplete',
                                     'lessons': [rows[key] for key in expected if key in rows], 'errors': failures})
        if len(rows) == len(expected):
            break
        if not args.watch or failures:
            raise RuntimeError(f'course incomplete: {len(rows)}/{len(expected)} verified; errors: {failures}')
        time.sleep(10)
    ordered = [rows[key] for key in expected]
    source_path = args.out / '源录像核验.json'
    waiting_reported = False
    while True:
        source = json.loads(source_path.read_text(encoding='utf-8')) if source_path.exists() else {}
        checked = {row['lessonId']: row for row in source.get('lessons', [])}
        source_ok = source.get('courseId') == args.course and set(checked) == set(expected) and all(
            checked[key].get('trackVerified') and checked[key].get('bytesVerified')
            and checked[key].get('bytes') == rows[key]['videoBytes'] for key in expected)
        if source_ok:
            break
        if not args.watch:
            raise RuntimeError('all lesson exports exist, but whole-course source metadata verification is incomplete')
        if not waiting_reported:
            print('[waiting] all lesson PDFs exported; waiting for complete source-recording metadata verification', flush=True)
            waiting_reported = True
        time.sleep(10)
    merged = args.out / '计算神经工程_整门课程.pdf'
    writer = PdfWriter()
    try:
        for row in ordered:
            writer.append(row['pdf'], outline_item=f"{row['number']:02d} {row['title']}")
        temporary = merged.with_suffix('.pdf.tmp')
        with temporary.open('wb') as stream:
            writer.write(stream)
        total = sum(row['pages'] for row in ordered)
        if len(PdfReader(temporary).pages) != total:
            raise RuntimeError('merged PDF page count mismatch')
        os.replace(temporary, merged)
    finally:
        writer.close()
    render_samples(merged, total, args.out / '核验资料' / '整课PDF渲染')
    contact_sheets(ordered, args.out)
    archive = args.out / '计算神经工程_分节PDF.zip'
    source_note = args.out / '源视频时长说明.json'
    report = {'courseId': args.course, 'courseTitle': '计算神经工程', 'expectedLessonIds': expected, 'status': 'verified',
                             'lessons': ordered, 'errors': {}, 'mergedPdf': str(merged), 'totalPages': total,
                             'sourceRecordingVerified': True, 'sourceMetadataSha256': hashlib.sha256(source_path.read_bytes()).hexdigest(),
                             'lessonArchive': str(archive), 'mergedPdfSha256': hashlib.sha256(merged.read_bytes()).hexdigest()}
    if source_note.exists():
        report['sourceNotes'] = [json.loads(source_note.read_text(encoding='utf-8'))]
    temporary_archive = archive.with_suffix('.zip.tmp')
    with zipfile.ZipFile(temporary_archive, 'w', compression=zipfile.ZIP_STORED, allowZip64=True) as package:
        for row in ordered:
            package.write(row['pdf'], arcname=Path(row['pdf']).name)
        package.writestr('验收记录.json', json.dumps(report, ensure_ascii=False, indent=2))
        if source_note.exists():
            package.write(source_note, arcname=source_note.name)
    with zipfile.ZipFile(temporary_archive) as package:
        if package.testzip() is not None:
            raise RuntimeError('lesson PDF archive CRC check failed')
    os.replace(temporary_archive, archive)
    atomic_json(report_path, report)
    print(json.dumps({'status': 'verified', 'lessons': len(ordered), 'pages': total, 'pdf': str(merged)}, ensure_ascii=False), flush=True)


if __name__ == '__main__':
    main()
