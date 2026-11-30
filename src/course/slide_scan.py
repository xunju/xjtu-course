"""Extract stable PPT candidate frames from an authorized course MP4.

The XJTU recording has a changing timestamp watermark and a bottom watermark.
The default crop excludes both before measuring visual change, so those overlays
do not create fake slide versions. This script only extracts evidence; OCR and
logical/version clustering happen in the Node layer.
"""

from __future__ import annotations

import argparse
import base64
import json
import os
import shutil
import subprocess
import tempfile
from pathlib import Path

import cv2
import numpy as np


def parse_crop(value: str | None, width: int, height: int) -> tuple[int, int, int, int]:
    if not value:
        # 1280x720 XJTU recordings: remove black side bars plus top/bottom overlays.
        x, y, w, h = 50, 40, min(1180, width - 50), min(640, height - 40)
    else:
        x, y, w, h = (int(v) for v in value.split(","))
    x = max(0, min(x, width - 1))
    y = max(0, min(y, height - 1))
    w = max(1, min(w, width - x))
    h = max(1, min(h, height - y))
    return x, y, w, h


def parse_roi(value: str | None, width: int, height: int) -> tuple[np.ndarray, int, int] | None:
    if not value:
        return None
    values = [float(v) for v in value.split(",")]
    if len(values) != 8 or any(v < 0 or v > 1 for v in values):
        raise ValueError("roi must contain eight normalized coordinates in clockwise order")
    points = np.array([[values[i] * width, values[i + 1] * height] for i in range(0, 8, 2)], dtype=np.float32)
    top = float(np.linalg.norm(points[1] - points[0]))
    bottom = float(np.linalg.norm(points[2] - points[3]))
    left = float(np.linalg.norm(points[3] - points[0]))
    right = float(np.linalg.norm(points[2] - points[1]))
    out_w = max(1, round(max(top, bottom)))
    out_h = max(1, round(max(left, right)))
    target = np.array([[0, 0], [out_w - 1, 0], [out_w - 1, out_h - 1], [0, out_h - 1]], dtype=np.float32)
    return cv2.getPerspectiveTransform(points, target), out_w, out_h


def scan(video: Path, out: Path, interval: float, threshold: float, crop_arg: str | None,
         keep_every: bool = False, sequential: bool = False, roi_arg: str | None = None,
         times_file: str | None = None) -> dict:
    threads = os.environ.get("XJTU_WORKER_THREADS", "")
    # Some Windows OpenCV wheels expose no setNumThreads symbol.  The
    # bundled runtime must still be able to scan; thread limiting is only a
    # performance hint and must never turn a valid video into a failed lesson.
    if threads.isdigit() and callable(getattr(cv2, "setNumThreads", None)):
        try:
            cv2.setNumThreads(max(1, min(8, int(threads))))
        except Exception:
            pass
    cap = cv2.VideoCapture(str(video))
    if not cap.isOpened():
        raise RuntimeError(f"cannot open video: {video}")
    fps = float(cap.get(cv2.CAP_PROP_FPS) or 0)
    count = int(cap.get(cv2.CAP_PROP_FRAME_COUNT) or 0)
    width = int(cap.get(cv2.CAP_PROP_FRAME_WIDTH) or 0)
    height = int(cap.get(cv2.CAP_PROP_FRAME_HEIGHT) or 0)
    duration = count / fps if fps > 0 else 0
    x, y, w, h = parse_crop(crop_arg, width, height)
    perspective = parse_roi(roi_arg, width, height)
    out.mkdir(parents=True, exist_ok=True)
    candidates: list[dict] = []
    prev = None
    index = 0

    def consume(frame, t):
        nonlocal prev, index
        roi = frame[y:y + h, x:x + w]
        small = cv2.resize(cv2.cvtColor(roi, cv2.COLOR_BGR2GRAY), (160, 90), interpolation=cv2.INTER_AREA)
        diff = 0.0 if prev is None else float(np.mean(cv2.absdiff(small, prev))) / 255.0
        is_candidate = prev is None or keep_every or diff >= threshold
        if is_candidate:
            image = out / f"frame-{index:06d}.jpg"
            # cv2.imwrite() can silently fail on Windows paths containing
            # Chinese characters. Encode first, then write bytes through
            # pathlib-compatible file I/O.
            # Cropping is only for detecting changes. Export the entire frame:
            # a watermark exclusion region may also contain slide text.
            export = cv2.warpPerspective(frame, perspective[0], (perspective[1], perspective[2])) if perspective else frame
            ok, encoded = cv2.imencode(".jpg", export, [cv2.IMWRITE_JPEG_QUALITY, 92])
            if not ok:
                raise RuntimeError(f"failed to encode candidate frame at {t:.3f}s")
            image.write_bytes(encoded.tobytes())
            candidates.append({
                "time": round(t, 3),
                "image": image.name,
                "change": round(diff, 6),
                "sample": base64.b64encode(small.tobytes()).decode("ascii"),
                "width": int(export.shape[1]),
                "height": int(export.shape[0]),
            })
            index += 1
        prev = small

    storyboard_times: list[float] = []
    if times_file:
        storyboard_times = [float(value) for value in json.loads(Path(times_file).read_text(encoding="utf-8"))]
        storyboard_times = sorted({round(value, 3) for value in storyboard_times if 0 <= value <= duration})

    # Storyboard supplies a sharp, semantically selected timestamp for each
    # cell. Re-sample those exact timestamps so the existing OCR/version/PDF
    # pipeline consumes the upstream project's best frames instead of only
    # retaining the storyboard as a sidecar preview.
    if storyboard_times:
        keep_every = True
        for t in storyboard_times:
            cap.set(cv2.CAP_PROP_POS_MSEC, t * 1000)
            ok, frame = cap.read()
            if ok:
                consume(frame, t)
        sampler = "storyboard"
    else:
        sampler = None

    ffmpeg = os.environ.get("FFMPEG") or shutil.which("ffmpeg")
    used_ffmpeg = False
    if storyboard_times:
        pass
    elif ffmpeg:
        # Let FFmpeg perform the expensive video decode and emit only the
        # requested sample rate. This is substantially faster than asking
        # OpenCV/Python to decode every frame of a one-hour recording.
        fps_filter = f"fps=1/{interval:.9f}"
        command = [ffmpeg, "-hide_banner", "-loglevel", "error", "-filter_threads", "2", "-i", str(video),
                   "-vf", fps_filter, "-an", "-f", "image2pipe", "-vcodec", "mjpeg",
                   "-threads", "2", "-q:v", "3", "pipe:1"]
        # A stderr pipe can fill while stdout is consumed, deadlocking a long
        # recording. Spool diagnostics to a temporary file instead.
        errors = tempfile.TemporaryFile()
        process = subprocess.Popen(command, stdout=subprocess.PIPE, stderr=errors,
                                   creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
        buffer = bytearray()
        sample_index = 0
        try:
            while True:
                chunk = process.stdout.read(64 * 1024)
                if not chunk:
                    break
                buffer.extend(chunk)
                while True:
                    start = buffer.find(b"\xff\xd8")
                    if start < 0:
                        if len(buffer) > 2:
                            del buffer[:-2]
                        break
                    end = buffer.find(b"\xff\xd9", start + 2)
                    if end < 0:
                        if start:
                            del buffer[:start]
                        break
                    payload = bytes(buffer[start:end + 2])
                    del buffer[:end + 2]
                    frame = cv2.imdecode(np.frombuffer(payload, dtype=np.uint8), cv2.IMREAD_COLOR)
                    if frame is None:
                        raise RuntimeError(f"invalid JPEG sample at index {sample_index}")
                    consume(frame, sample_index * interval)
                    sample_index += 1
            code = process.wait()
            if code != 0:
                errors.seek(0)
                error = errors.read().decode("utf-8", errors="replace")[-1000:]
                raise RuntimeError(f"ffmpeg sample extraction failed ({code}): {error}")
            if not sample_index:
                raise RuntimeError("ffmpeg decoded no sample frames")
            used_ffmpeg = True
        finally:
            if process.poll() is None:
                process.kill()
                process.wait()
            process.stdout.close()
            errors.close()

    if not used_ffmpeg and not storyboard_times:
        # Fallback for environments without FFmpeg. The packaged runtime has
        # FFmpeg, but keeping the OpenCV path makes the script usable in dev.
        t = 0.0
        next_sample = 0.0
        while t < duration + 0.01:
            if sequential:
                ok, frame = cap.read()
                if not ok:
                    break
                frame_time = float(cap.get(cv2.CAP_PROP_POS_MSEC) or 0) / 1000.0
                if frame_time + 1e-6 < next_sample:
                    continue
                t = next_sample
                next_sample += interval
            else:
                cap.set(cv2.CAP_PROP_POS_MSEC, t * 1000)
                ok, frame = cap.read()
            if not ok:
                break
            consume(frame, t)
            t += interval
    cap.release()
    if not candidates:
        raise RuntimeError("video produced no candidate frames")
    manifest = {
        "source": str(video),
        "duration": round(duration, 3),
        "fps": round(fps, 6),
        "sourceSize": [width, height],
        "crop": [x, y, w, h],
        "exportCrop": [0, 0, width, height],
        "perspective": {"points": [float(v) for v in roi_arg.split(",")], "outputSize": [perspective[1], perspective[2]]} if perspective else None,
        "interval": interval,
        "threshold": threshold,
        "sampler": sampler or ("ffmpeg" if used_ffmpeg else "opencv"),
        "candidates": candidates,
    }
    (out / "manifest.json").write_text(json.dumps(manifest, ensure_ascii=False, indent=2), encoding="utf-8")
    return manifest


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("video", type=Path)
    parser.add_argument("--out", type=Path, required=True)
    parser.add_argument("--interval", type=float, default=0.3)
    parser.add_argument("--threshold", type=float, default=0.03)
    parser.add_argument("--crop", default=None, help="x,y,w,h")
    parser.add_argument("--roi", default=None, help="x1,y1,x2,y2,x3,y3,x4,y4 normalized clockwise points")
    parser.add_argument("--keep-every", action="store_true")
    parser.add_argument("--sequential", action="store_true", help="decode once in order; avoids random seeks for very small intervals")
    parser.add_argument("--times-file", default=None, help="JSON array of exact timestamps selected by storyboard")
    args = parser.parse_args()
    if args.interval <= 0 or args.threshold < 0:
        parser.error("interval must be > 0 and threshold must be >= 0")
    print(json.dumps(scan(args.video, args.out, args.interval, args.threshold, args.crop, args.keep_every, args.sequential, args.roi, args.times_file),
                     ensure_ascii=False))


if __name__ == "__main__":
    main()
