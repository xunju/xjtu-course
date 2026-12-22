"""Streaming, conservative slide selection for a mostly static presentation track.

Only collapse a build if all strong changes lie on previously empty background.
Never decide containment from OCR, average similarity, or frame order alone.
"""
from collections import deque
from dataclasses import dataclass

import cv2
import numpy as np


def _delta(a, b):
    # Retain chroma: charts can change colour without changing luminance.
    blue, green, red = cv2.split(cv2.absdiff(a, b))
    return cv2.max(cv2.max(blue, green), red)


def changed(delta, threshold):
    # A peak of local energy catches a digit even on an otherwise blank screen.
    if cv2.mean(delta)[0] > 255 * threshold:
        return True
    count = cv2.countNonZero(cv2.compare(delta, 30, cv2.CMP_GT))
    if count < 2:
        return False
    if count >= 5 and cv2.minMaxLoc(cv2.blur(delta, (6, 6)))[1] >= 17:
        return True
    # A thin minus can occupy only three downscaled pixels. Do not rely on
    # a large window alone. Require a compact high-contrast peak as well.
    return cv2.minMaxLoc(delta)[1] >= 60 and cv2.minMaxLoc(cv2.blur(delta, (3, 3)))[1] >= 24


def _shifted_picture(old, new, ink, strong):
    """Recognize a slightly re-centred photo followed by a new picture.

    Only a dense isolated rectangle may move. Never register an entire slide:
    that could conceal edits to individual symbols elsewhere on the page.
    """
    _, _, stats, _ = cv2.connectedComponentsWithStats(ink.astype(np.uint8))
    for x, y, w, h, area in stats[1:]:
        if min(w, h) < 44 or area < 0.88 * w * h or area < 0.04 * ink.size:
            continue
        if min(x, y, ink.shape[1] - x - w, ink.shape[0] - y - h) < 4:
            continue
        box = np.s_[y:y+h, x:x+w]
        region = new[y-4:y+h+4, x-4:x+w+4]
        scores = cv2.matchTemplate(region, old[box], cv2.TM_CCOEFF_NORMED)
        _, score, _, (u, v) = cv2.minMaxLoc(scores)
        if score < 0.98 or (u, v) == (4, 4):
            continue
        # A photo may contain disconnected labels. Check the entire aligned
        # interior (not just its largest component), including those labels.
        diff = _delta(region[v:v+h, u:u+w], old[box])[2:-2, 2:-2]
        if cv2.minMaxLoc(cv2.blur(diff, (5, 5)))[1] > 20:
            continue
        # Recompute the guard without the matched photo. A second image may
        # touch its lower edge, but cannot cover adjacent text.
        other = ink.astype(np.uint8)
        other[box] = 0
        remaining = cv2.dilate(other, np.ones((5, 5), np.uint8)) != 0
        outside = strong.copy()
        outside[box] = False
        dx, dy = u - 4, v - 4
        outside[y+dy:y+dy+h, x+dx:x+dx+w] = False
        if outside.sum() > 0.02 * ink.size and not np.any(strong & remaining):
            return True
    return False


def contains_previous(old, new):
    """Strictly additive changes to a flat canvas, not substitutions/highlights."""
    # Estimate the background from the entire page, not the changed rectangle:
    # the latter could be a solid colour in a diagram that has been replaced.
    pixels = old[::5, ::5].reshape(-1, 3)
    bg = np.median(pixels, axis=0)
    if np.mean(np.max(np.abs(pixels - bg), axis=1) <= 16) < 0.55:
        return False
    ink = cv2.inRange(old, tuple(bg - 22), tuple(bg + 22)) == 0
    if ink.sum() < 30:
        return False
    # A new stroke touching old ink can turn a digit into a different digit.
    occupied = cv2.dilate(ink.astype(np.uint8), np.ones((5, 5), np.uint8)) != 0
    delta = _delta(old, new)
    strong = delta > 40
    if strong.sum() < 10:
        return False
    # Adding a single sign, exponent or decimal in whitespace can reverse
    # the meaning of an expression without touching any existing ink.
    x, y, w, h = cv2.boundingRect(strong.astype(np.uint8))
    if max(w, h) <= 24:
        # An isolated caption in a different area can still be a build.
        nearby = ink[max(0, y-30):y+h+30, max(0, x-30):x+w+30]
        if nearby.any():
            return False
    if np.any(occupied & strong):
        return strong.sum() > 0.02 * ink.size and _shifted_picture(old, new, ink, strong)
    return not np.any(ink & (delta > 28))


def _moving_patch(before, middle, after, moving):
    """Translation of the same overlay on a static canvas, not A → digit → A."""
    a = _delta(before, middle) > 38
    b = _delta(before, after) > 38
    x, y, w, h = cv2.boundingRect(a.astype(np.uint8))
    if min(w, h) < 2 or max(w, h) > 160 or a.sum() < 8:
        return False
    # Once motion is established, ignore the last position before returning
    # to the identical underlying slide. An isolated flash isn't movement.
    if not b.any():
        return moving
    u, v, width, height = cv2.boundingRect(b.astype(np.uint8))
    if max(abs(w-width), abs(h-height)) > 2 or max(abs(x-u), abs(y-v)) < 3:
        return False
    left = np.s_[y:y+h, x:x+w]
    right = np.s_[v:v+height, u:u+width]
    mask = a[left]
    aligned = cv2.resize(b[right].astype(np.uint8), (w, h), interpolation=cv2.INTER_NEAREST) != 0
    overlap = mask & aligned
    small = max(w, h) <= 13
    if overlap.sum() < (0.55 if small else 0.94) * (mask | aligned).sum():
        return False
    translated = cv2.resize(after[right], (w, h))
    return np.mean(_delta(middle[left], translated)[overlap] < 48) > (0.62 if small else 0.96)


def _growing_stroke(before, middle, after):
    """One uninterrupted pen stroke: new ink extends, never replaces, old ink."""
    added = _delta(before, middle) > 50
    more = _delta(middle, after) > 50
    if not 3 <= more.sum() <= 400 or not 4 <= added.sum() <= 5000 or (more & added).any():
        return False
    x, y, w, h = cv2.boundingRect(more.astype(np.uint8))
    if max(w, h) > 65 or min(w, h) > 18:
        return False
    area = np.s_[max(0, y-2):y+h+2, max(0, x-2):x+w+2]
    touching = cv2.dilate(more[area].astype(np.uint8), np.ones((3, 3), np.uint8)) != 0
    join = touching & added[area]
    if not join.any():
        return False
    color = np.median(middle[area][join], axis=0)
    return np.mean(np.max(np.abs(after[area][more[area]] - color), axis=1) < 36) > .85


def _dissolve(before, middle, after):
    d = _delta(before, middle)
    mask = d > 28
    tail = _delta(before, after)
    # Dissolves have an intermediate intensity over the same changing pixels.
    # Test the blend itself so A → short unrelated B → C is not dropped.
    mask &= tail > 40
    if mask.sum() < 20:
        return False
    alpha = np.median(d[mask] / tail[mask])
    if not 0.04 < alpha < 0.96:
        return False
    guess = cv2.addWeighted(before, 1 - alpha, after, alpha, 0)
    return np.mean(_delta(guess, middle)[d > 28] < 20) > 0.95


@dataclass
class Run:
    frame: np.ndarray
    anchor: np.ndarray
    view: np.ndarray
    time: float
    count: int = 1


class StableSlides:
    def __init__(self, emit, threshold, mode):
        self.emit = emit
        self.threshold = threshold
        self.mode = mode
        self.run = None
        self.previous = None
        self.recent = deque(maxlen=32)
        self.pages = []
        self.last_motion = None
        self.motion_count = 0
        self.moving = False

    def feed(self, frame, roi, t):
        view = cv2.resize(roi, (480, 270), interpolation=cv2.INTER_AREA)
        if self.run is not None:
            # Compare against a fixed anchor, so small steps of a slow fade
            # accumulate instead of resetting the threshold on every frame.
            if not changed(_delta(self.run.anchor, view), self.threshold):
                self.run.count += 1
                # Keep a settled frame, not the first JPEG after a cut.
                if self.run.count <= 3:
                    self.run.frame = frame
                    self.run.view = view
                return
            self._finish_run(view, t)
        self.run = Run(frame, view, view, t)

    def finish(self):
        if self.run is not None:
            self._finish_run(None)
        return self.pages

    def _finish_run(self, following, t=None):
        run = self.run
        view = run.view
        # A uniform black/white separator is not a slide. Keep one fallback
        # for a uniformly blank input so the export remains diagnosable.
        if (max(cv2.meanStdDev(view)[1].ravel()) < 3 and np.ptp(view, axis=(0, 1)).max() < 60
                and (following is not None or self.pages)):
            self.previous = None
            return
        short = following is not None and (run.count == 1 or t - run.time <= .45)
        if short and self.previous is not None:
            if _moving_patch(self.previous, view, following, self.moving):
                self.moving = True
                return
            self.moving = False
            if _dissolve(self.previous, run.anchor, following) or _growing_stroke(self.previous, view, following):
                return
        else:
            self.moving = False
        if run.count == 1 and following is not None and self.previous is not None:
            # Continuous noisy motion is not a succession of clean slides.
            # Throttle it only when both neighbours also change densely.
            dense = all(cv2.countNonZero(cv2.compare(_delta(view, neighbor), 24, cv2.CMP_GT))
                        > view.shape[0] * view.shape[1] * 0.35 for neighbor in (self.previous, following))
            # A run of fast slide cuts may change the whole background. Only
            # throttle sustained, densely textured motion with no flat canvas.
            textured = dense and np.mean(_delta(view, cv2.blur(view, (7, 7))) > 16) > 0.25
            self.motion_count = self.motion_count + 1 if textured else 0
            if self.motion_count >= 4 and run.time - self.last_motion < 3:
                return
            self.last_motion = run.time if textured else None
        else:
            self.motion_count = 0
            self.last_motion = None
        for old, item in reversed(self.recent):
            if not changed(_delta(old, view), self.threshold):
                visits = item['occurrences'] if 'occurrences' in item else item.setdefault('revisits', [])
                visits.append(round(run.time, 3))
                self.previous = view
                return
        diff = 0 if self.previous is None else cv2.mean(_delta(self.previous, view))[0] / 255
        page = self.emit(run.frame, run.time, diff, view)
        if (self.mode == 'smart' and self.previous is not None and self.recent
                and self.previous is self.recent[-1][0] and contains_previous(self.previous, view)):
            prior = self.pages.pop()
            old_view, _ = self.recent.pop()
            page['alternatives'] = prior.get('alternatives', [])
            alternative = {
                'image': 'scan/' + prior['image'], 'firstSeen': prior['time'],
                'occurrences': [prior['time'], *prior.get('revisits', [])],
            }
            page['alternatives'].append(alternative)
            # A → A+B → A → A+B is a single build, not an extra partial.
            self.recent.append((old_view, alternative))
        self.pages.append(page)
        self.recent.append((view, page))
        self.previous = view
