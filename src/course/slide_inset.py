"""Conservative detector for a moving 16:9 inset on a black side bar.

This is a sampling mask, never a crop of the exported page. No suppression on
ordinary slide backgrounds or when the caller specified a detection region.
"""
import cv2
import numpy as np


def _box(frame, right):
    """Find a single textured side panel with a well-defined vertical edge."""
    height, width = frame.shape[:2]
    if min(height, width) < 240:
        return None
    side = frame[:, -(width//4):][:, ::-1] if right else frame[:, :width//4]
    gray = cv2.cvtColor(side, cv2.COLOR_BGR2GRAY)
    strip = gray[:, :round(width * .06)]
    bright = np.flatnonzero((strip > 12).mean(axis=1) > .35)
    if not len(bright):
        return None
    top, bottom = int(bright[0]), int(bright[-1]) + 1
    h = bottom - top
    if not .09 * height <= h <= .24 * height or len(bright) < .9 * h:
        return None
    # Require black pillarboxing, not an arbitrary rectangle on a dark slide.
    if np.mean(np.concatenate([strip[:top], strip[bottom:]]) > 10) > .01:
        return None
    band = gray[top:bottom]
    lo, hi = round(1.65 * h), round(1.90 * h)
    if hi >= band.shape[1]:
        return None
    edge = cv2.absdiff(band[:, lo-1:hi], band[:, lo:hi+1]).mean(axis=0)
    if edge.max() < 15:
        return None
    w = lo + int(edge.argmax())
    inner = band[3:-3, 3:w-3]
    if inner.std() < 20 or np.mean(cv2.absdiff(inner, cv2.blur(inner, (5, 5))) > 5) < .08:
        return None
    return (width-w if right else 0, top, width if right else w, bottom)


def _similar(a, b, tolerance):
    return b is not None and all(abs(x-y) <= tolerance for x, y in zip(a, b))


def detect_inset(cap):
    """Probe only the spare OpenCV reader; FFmpeg supplies all original samples."""
    ok, first = cap.read()
    if not ok:
        return None
    box = _box(first, False) or _box(first, True)
    if not box:
        return None
    right = box[0] != 0
    x, y, u, v = box
    previous = first[y+5:v-5, x+5:u-5]
    motion = 0
    for ms in (750, 1500, 2250, 3000, 3750, 4500):
        if not cap.set(cv2.CAP_PROP_POS_MSEC, ms):
            return None
        ok, image = cap.read()
        if not ok or not _similar(box, _box(image, right), 6):
            return None
        current = image[y+5:v-5, x+5:u-5]
        delta = cv2.cvtColor(cv2.absdiff(previous, current), cv2.COLOR_BGR2GRAY)
        motion += np.mean(delta > 10) >= .012
        previous = current
    return box if motion >= 3 else None


def mask_inset(frame, roi, origin, box):
    """Do not hide edits when the camera disappears or the layout changes."""
    if not _similar(box, _box(frame, box[0] != 0), 7):
        return roi
    x, y, u, v = box
    left, top = origin
    # Small guard band for chroma subsampling and ringing at the inset edge.
    out = roi.copy()
    out[max(0, y-top-5):max(0, v-top+6), max(0, x-left-4):max(0, u-left+4)] = 0
    # Use the analysis pixels for slide detail, not for symmetric black bars.
    # Preserve marks in a margin. Allow one column of codec ringing adjacent
    # to a strong edge, but no other bright pixels in either bar.
    gray = cv2.cvtColor(out, cv2.COLOR_BGR2GRAY)
    mean = cv2.reduce(gray, 0, cv2.REDUCE_AVG, dtype=cv2.CV_32F).ravel()
    active = np.flatnonzero(mean > 60)
    if len(active):
        pad = int(active[0])
        if (4 <= pad <= .20 * len(mean) and active[-1] == len(mean)-pad-1
                and gray[:, :pad-1].max() < 25 and gray[:, 1-pad:].max() < 25
                and mean[pad-1] < .35 * mean[pad] and mean[-pad] < .35 * mean[-pad-1]
                and gray[:, pad-1].max() < 70 and gray[:, -pad].max() < 70):
            return out[:, pad:-pad]
    return out
