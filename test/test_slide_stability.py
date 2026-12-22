"""Adversarial checks for the streaming static-presentation selector."""
from pathlib import Path
import sys
import unittest

import cv2
import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'src' / 'course'))
from slide_stability import StableSlides, contains_previous


def slide(text='Law of motion', shade=250):
    im = np.full((270, 480, 3), shade, np.uint8)
    return cv2.putText(im, text, (36, 65), cv2.FONT_HERSHEY_SIMPLEX, .75,
                       (0, 0, 0) if shade > 100 else (250, 250, 250), 2)


def select(frames, mode='smart', interval=.3):
    def emit(frame, t, diff, view):
        return {'time': round(t, 3), 'image': f'frame-{round(t / interval):06d}.jpg', 'frame': frame}
    scanner = StableSlides(emit, .03, mode)
    for index, frame in enumerate(frames):
        scanner.feed(frame, frame, index * interval)
    return scanner.finish()


class SlideStability(unittest.TestCase):
    def test_isolated_photo_may_move_but_never_change(self):
        rng = np.random.default_rng(29)
        photo = rng.integers(0, 170, (78, 136, 3), dtype=np.uint8)
        photo[19:39, 14:34] = 250
        photo[24:33, 19:29] = 0  # disconnected label inside the picture
        a, b = slide(), slide()
        a[74:152, 120:256] = photo
        b[74:152, 122:258] = photo
        b[152:230, 122:258] = (60, 70, 110)
        self.assertTrue(contains_previous(a, b))
        edit = b.copy()
        edit[98:102, 143:148] = 245
        self.assertFalse(contains_previous(a, edit))
        b[50:57, 42:55] = 190
        self.assertFalse(contains_previous(a, b))

    def test_short_digit_and_highlight_are_not_a_pointer(self):
        base = slide()
        num = cv2.putText(base.copy(), '3', (220, 122), 0, .43, (0, 0, 0), 1)
        edit = cv2.putText(base.copy(), '8', (220, 122), 0, .43, (0, 0, 0), 1)
        high = num.copy()
        high[110:125, 218:231, 0] = 0
        for step in (edit, high):
            for mode in ('smart', 'full'):
                pages = select([num, num, step, num, num], mode)
                self.assertEqual(len(pages), 2)
                self.assertEqual(pages[0]['revisits'], [.9])

    def test_fine_sign_and_single_digit_on_blank_slide(self):
        original = cv2.resize(slide(), (1180, 640))
        original = cv2.putText(original, 'x =   2', (340, 220), 0, .9, (0, 0, 0), 2)
        signed = original.copy()
        signed[211:212, 410:418] = 0
        for mode in ('smart', 'full'):
            pages = select([original]*8 + [signed]*5, mode)
            self.assertEqual(int(pages[-1]['frame'][211, 410:418].max()), 0)
            self.assertEqual(len(pages), 2)
        single = np.full_like(original, 255)
        cv2.putText(single, '3', (100, 100), 0, .5, (0, 0, 0), 1)
        self.assertEqual(len(select([original, single, single, original], 'full')), 2)

    def test_isolated_operator_and_exponent_are_not_builds(self):
        base = cv2.resize(slide(), (1180, 640))
        cv2.putText(base, 'x =', (300, 240), 0, 2, (0, 0, 0), 2)
        cv2.putText(base, '2', (531, 240), 0, 2, (0, 0, 0), 2)
        for symbol, position in [('-', (449, 240)), ('+', (449, 240)), ('3', (601, 207))]:
            edit = cv2.putText(base.copy(), symbol, position, 0, 1.5, (0, 0, 0), 2)
            with self.subTest(symbol=symbol):
                self.assertEqual(len(select([base]*5 + [edit]*5)), 2)

    def test_rapid_pages_and_single_sample_tail_survive(self):
        pages = [slide(f'Page {n}', 40 if n % 2 else 235) for n in range(11)]
        self.assertEqual(len(select(pages)), 11)
        self.assertEqual(len(select([pages[0]]*4 + [pages[-1]])), 2)
        self.assertEqual(len(select([pages[0], np.zeros_like(pages[0]), pages[-1]])), 2)

    def test_pointer_traverses_static_slide(self):
        base = slide()
        for laser in (False, True):
            frames = []
            for i in range(20):
                frame = base.copy()
                x = 45 + 15*i
                if laser:
                    cv2.circle(frame, (x, 135), 3, (0, 0, 255), -1)
                else:
                    arrow = np.array([[x, 135], [x, 143], [x+2, 141], [x+4, 144], [x+5, 143], [x+4, 140], [x+6, 140]])
                    cv2.fillPoly(frame, [arrow], (255, 255, 255))
                    cv2.polylines(frame, [arrow], True, (0, 0, 0), 1)
                frames.append(frame)
            self.assertEqual(len(select([base]*5 + frames + [base]*5)), 1)

    def test_fade_even_at_fast_sampling(self):
        start = slide()
        end = cv2.rectangle(start.copy(), (141, 133), (341, 199), (85, 115, 146), -1)
        fade = [cv2.addWeighted(start, 1-i/15, end, i/15, 0) for i in range(1, 15)]
        for mode, n in [('smart', 1), ('full', 2)]:
            pages = select([start]*10 + fade + [end]*12, mode, .1)
            self.assertEqual(len(pages), n)
            np.testing.assert_array_equal(pages[-1]['frame'], end)

    def test_flying_rectangle_no_intermediates(self):
        base = slide()
        frames = [cv2.rectangle(base.copy(), (x, 133), (x+51, 190), (25, 90, 140), -1)
                  for x in range(380, 139, -30)]
        pages = select([base]*5 + frames + [frames[-1]]*5)
        self.assertEqual(len(pages), 1)
        np.testing.assert_array_equal(pages[-1]['frame'], frames[-1])

    def test_continuous_stroke_not_33_slides(self):
        base = slide()
        frames = [cv2.line(base.copy(), (70, 130), (70+i*9, 130), (15, 15, 220), 2) for i in range(1, 34)]
        pages = select([base]*5 + frames + [frames[-1]]*5)
        self.assertEqual(len(pages), 1)
        np.testing.assert_array_equal(pages[-1]['frame'], frames[-1])

    def test_revisiting_partials_never_changes_earlier_content(self):
        a = slide()
        b = cv2.rectangle(a.copy(), (121, 134), (200, 188), (65, 140, 60), -1)
        result = select([a]*3 + [b]*3 + [a]*3 + [b]*3)
        self.assertEqual(len(result), 1)
        self.assertEqual(result[0]['revisits'], [2.7])
        self.assertEqual(result[0]['alternatives'][0]['occurrences'], [0, 1.8])
        c = slide('New chapter')
        self.assertEqual(len(select([a]*3 + [c]*3 + [a]*3 + [b]*3)), 3)

    def test_noisy_motion_bounded_but_retains_following_slide(self):
        rng = np.random.default_rng(39)
        frames = [rng.integers(0, 255, (270, 480, 3), dtype=np.uint8) for _ in range(35)]
        pages = select(frames + [slide()]*4)
        self.assertLess(len(pages), 11)
        np.testing.assert_array_equal(pages[-1]['frame'], slide())
