"""Moving lecturer panels should not replace edits on a stationary slide."""
from pathlib import Path
import sys
import tempfile
import unittest

import cv2
import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'src' / 'course'))
from slide_inset import detect_inset, mask_inset
from slide_stability import StableSlides


class SidePanelTests(unittest.TestCase):
    def panel(self, path, *, moving, right=False, bars=True):
        rng = np.random.default_rng(88)
        writer = cv2.VideoWriter(str(path), cv2.VideoWriter_fourcc(*'mp4v'), 4, (640, 360))
        self.assertTrue(writer.isOpened())
        patch = rng.integers(40, 175, (72, 128, 3), dtype=np.uint8)
        for k in range(24):
            image = np.full((360, 640, 3), 250, np.uint8)
            if bars:
                image[:, :80] = image[:, -80:] = 0
            image[145:217, :128] = np.roll(patch, k if moving else 0, axis=1)
            cv2.putText(image, 'a = ' + ('3' if k < 12 else '8'), (202, 190), 0, 1, (0, 0, 0), 2)
            writer.write(cv2.flip(image, 1) if right else image)
        writer.release()
        cap = cv2.VideoCapture(str(path))
        try:
            return detect_inset(cap)
        finally:
            cap.release()

    def test_texture_or_motion_alone_is_not_enough(self):
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / 'panel.mp4'
            self.assertIsNone(self.panel(path, moving=False))
            self.assertIsNone(self.panel(path, moving=True, bars=False))

    def test_moving_panel_on_either_edge_but_not_the_digit_is_ignored(self):
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / 'panel.mp4'
            for right in (False, True):
                box = self.panel(path, moving=True, right=right)
                self.assertIsNotNone(box)
                self.assertEqual(box[0] > 0, right)
                cap = cv2.VideoCapture(str(path))
                def emit(frame, t, diff, view):
                    return {'frame': frame, 'time': t, 'image': 'frame.jpg'}
                selector = StableSlides(emit, .03, 'smart')
                try:
                    for i in range(24):
                        ok, frame = cap.read()
                        self.assertTrue(ok)
                        original = frame.copy()
                        view = mask_inset(frame, frame, (0, 0), box)
                        np.testing.assert_array_equal(original, frame)
                        selector.feed(frame, view, i / 4)
                finally:
                    cap.release()
                self.assertEqual([p['time'] for p in selector.finish()], [0, 3])
                other = np.full_like(frame, 255)
                cv2.putText(other, 'New slide', (12, 178), 0, .8, (0, 0, 0), 2)
                np.testing.assert_array_equal(other, mask_inset(other, other, (0, 0), box))
