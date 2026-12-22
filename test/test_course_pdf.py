"""Regression checks for full-frame JPEG export and strict ordered merging."""
import importlib.util
import json
from pathlib import Path
import tempfile
import unittest
import zipfile

from PIL import Image
from pypdf import PdfReader

ROOT = Path(__file__).resolve().parents[1]


def module(name, path):
    spec = importlib.util.spec_from_file_location(name, path)
    result = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(result)
    return result


finalize = module('finalize_course', ROOT / 'scripts/finalize-course.py')
exporter = module('course_export', ROOT / 'src/course/course_export.py')
merger = module('merge_course', ROOT / 'src/course/merge_course.py')


class CoursePDFTests(unittest.TestCase):
    def test_export_embeds_jpegs_and_converts_other_inputs(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            inputs = [root / name for name in ('first.jpg', 'second.png', 'last.jpg')]
            slides = []
            for index, image in enumerate(inputs):
                Image.new('RGB' if index == 0 else 'L', (200 + index, 150), 'white').save(image)
                slides.append({'chapter': 'first' if index < 2 else 'second',
                               'versions': [{'image': str(image), 'firstSeen': index}]})
            source = root / 'slides.json'
            source.write_text(json.dumps({'slides': slides}))
            output = root / 'export'
            exporter.export(source, output, image_zip=True)
            pdf = output / 'course.pdf'
            pages = PdfReader(pdf).pages
            self.assertEqual([p.images[0].image.size for p in pages], [(200, 150), (201, 150), (202, 150)])
            self.assertEqual(pages[0]['/Resources']['/XObject']['/Image'].get_data(), inputs[0].read_bytes())
            with zipfile.ZipFile(output / 'images.zip') as archive:
                self.assertEqual(len(archive.namelist()), 3)
            exporter.export(source, root / 'a4', layout='a4')
            self.assertEqual(PdfReader(root / 'a4/course.pdf').pages[1].images[0].image.size, (1240, 1754))
            good_bytes = pdf.read_bytes()
            inputs[-1].write_bytes(b'invalid image')
            with self.assertRaises(OSError):
                finalize.write_image_pdf(inputs, pdf)
            inputs[-1].unlink()
            with self.assertRaisesRegex(FileNotFoundError, 'missing slide image'):
                exporter.export(source, output)
            self.assertEqual(pdf.read_bytes(), good_bytes)

    def test_export_and_merge_preserve_order_and_reject_missing_pages(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            lessons = []
            for name, width in [('20-second', 320), ('10-first', 640)]:
                lesson = root / name
                lesson.mkdir()
                image = lesson / 'page.jpg'
                Image.new('RGB', (width, 180), 'white').save(image)
                finalize.write_image_pdf([image], lesson / 'course.pdf')
                (lesson / 'course.json').write_text(json.dumps({'chapters': [{'pages': [{'image': 'page.jpg'}]}]}))
                lessons.append(lesson)
            result = root / 'course-all.pdf'
            self.assertEqual(merger.merge(root, result, lessons), 2)
            self.assertEqual([int(page.mediabox.width) for page in PdfReader(result).pages], [320, 640])
            good_bytes = result.read_bytes()
            with self.assertRaisesRegex(RuntimeError, 'duplicate'):
                merger.merge(root, result, [lessons[0], lessons[0]])
            (lessons[1] / 'course.json').write_text(json.dumps({'chapters': [{'pages': [{}, {}]}]}))
            with self.assertRaisesRegex(RuntimeError, 'mismatch'):
                merger.merge(root, result, lessons)
            self.assertEqual(result.read_bytes(), good_bytes, 'a failed merge must preserve the previous PDF')


if __name__ == '__main__':
    unittest.main()
