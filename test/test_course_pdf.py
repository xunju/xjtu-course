"""Regression checks for full-frame JPEG export and strict ordered merging."""
import importlib.util
import json
from pathlib import Path
import tempfile
import unittest

from PIL import Image
from pypdf import PdfReader

ROOT = Path(__file__).resolve().parents[1]


def module(name, path):
    spec = importlib.util.spec_from_file_location(name, path)
    result = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(result)
    return result


finalize = module('finalize_course', ROOT / 'scripts/finalize-course.py')
merger = module('merge_course', ROOT / 'src/course/merge_course.py')


class CoursePDFTests(unittest.TestCase):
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
