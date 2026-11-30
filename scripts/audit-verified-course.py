"""Independently check the delivered PDFs, source evidence and lesson archive."""
import argparse
import hashlib
import json
import sys
import zipfile
from pathlib import Path

from PIL import Image
from pypdf import PdfReader

sys.stdout.reconfigure(encoding='utf-8')


def digest(path):
    with Path(path).open('rb') as stream:
        return hashlib.file_digest(stream, 'sha256').hexdigest()


def require(condition, message):
    if not condition:
        raise RuntimeError(message)


def image_bytes(page):
    resources = page['/Resources']['/XObject']
    require(len(resources) == 1, 'expected one full-frame image per PDF page')
    return next(iter(resources.values())).get_object().get_data()


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('folder', type=Path)
    parser.add_argument('--state', type=Path, required=True)
    args = parser.parse_args()
    report = json.loads((args.folder / '验收记录.json').read_text(encoding='utf-8'))
    source_path = args.folder / '源录像核验.json'
    source = json.loads(source_path.read_text(encoding='utf-8'))
    state = json.loads(args.state.read_text(encoding='utf-8-sig'))
    expected = report['expectedLessonIds']
    rows = report['lessons']
    require(report['status'] == 'verified' and not report['errors'], 'incomplete report')
    require(len(expected) == len(set(expected)) == len(rows), 'lesson roster mismatch')
    require([row['lessonId'] for row in rows] == expected, 'lesson order mismatch')
    require(report['sourceRecordingVerified'] and source['status'] == 'verified', 'source verification incomplete')
    require(digest(source_path) == report['sourceMetadataSha256'], 'source metadata hash mismatch')
    sources = {row['lessonId']: row for row in source['lessons']}
    require(set(sources) == set(expected), 'source roster mismatch')
    merged = PdfReader(report['mergedPdf'])
    require(digest(report['mergedPdf']) == report['mergedPdfSha256'], 'merged PDF hash mismatch')
    require(len(merged.outline) == len(expected), 'course bookmark count mismatch')
    total = 0
    delivered = {Path(row['pdf']).name for row in rows} | {Path(report['mergedPdf']).name}
    require({p.name for p in args.folder.glob('*.pdf')} == delivered, 'unexpected PDF file in deliverables')
    with zipfile.ZipFile(report['lessonArchive']) as archive:
        require(archive.testzip() is None, 'archive CRC mismatch')
        require({p for p in archive.namelist() if p.endswith('.pdf')} == delivered - {Path(report['mergedPdf']).name}, 'archive lesson roster mismatch')
        for index, row in enumerate(rows):
            lesson_id = row['lessonId']
            completed = [value for value in state['lessons'].values()
                         if str(value.get('courseId')) == report['courseId']
                         and str(value.get('lessonId')) == lesson_id
                         and value.get('status') == 'completed'
                         and (Path(value['out']) / 'scan' / 'manifest.json').is_file()
                         and digest(Path(value['out']) / 'scan' / 'manifest.json') == row['scanManifestSha256']]
            require(bool(completed), f'no matching completed scan: {lesson_id}')
            scan = json.loads((Path(completed[0]['out']) / 'scan' / 'manifest.json').read_text(encoding='utf-8'))
            require(Path(scan['source']).stat().st_size == row['videoBytes'], f'video size mismatch: {lesson_id}')
            source_row = sources[lesson_id]
            require(source_row['trackVerified'] and source_row['bytesVerified'] and source_row['bytes'] == row['videoBytes'], f'source evidence mismatch: {lesson_id}')
            require(row['fullDecodeVerified'] and row['retainsEveryCandidate'], f'missing full decode evidence: {lesson_id}')
            require(digest(row['pdf']) == row['pdfSha256'], f'lesson PDF hash mismatch: {lesson_id}')
            require(hashlib.sha256(archive.read(Path(row['pdf']).name)).hexdigest() == row['pdfSha256'], f'archived PDF mismatch: {lesson_id}')
            reader = PdfReader(row['pdf'])
            require(len(reader.pages) == row['pages'] == row['candidatePages'] == len(scan['candidates']), f'candidate count mismatch: {lesson_id}')
            require(merged.get_destination_page_number(merged.outline[index]) == total, f'bookmark page mismatch: {lesson_id}')
            width, height = row['sourceSize']
            for page_index, page in enumerate(reader.pages):
                evidence = args.folder / '核验资料' / lesson_id / '完整画面' / f'{page_index+1:04d}.jpg'
                with Image.open(evidence) as picture:
                    require(picture.size == (width, height), f'cropped evidence: {lesson_id}')
                    picture.verify()
                require(tuple(float(v) for v in page.mediabox) == (0, 0, width, height), f'PDF size mismatch: {lesson_id}')
                payload = image_bytes(page)
                require(hashlib.sha256(payload).hexdigest() == digest(evidence), f'PDF image mismatch: {lesson_id}/{page_index+1}')
                require(payload == image_bytes(merged.pages[total + page_index]), f'merged page order/content mismatch: {lesson_id}/{page_index+1}')
            total += len(reader.pages)
    require(total == report['totalPages'] == len(merged.pages), 'total page count mismatch')
    result = {'status': 'passed', 'lessons': len(rows), 'pages': total,
              'checks': ['source identity and byte counts', 'completed scan hashes',
                         'all JPEG files readable and full frame', 'every candidate embedded',
                         'merged page content and order', 'bookmark destinations',
                         'PDF checksums', 'archive CRC and checksums']}
    print(json.dumps(result, ensure_ascii=False))


if __name__ == '__main__':
    main()
