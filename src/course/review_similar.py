"""Compute perceptual difference hashes for review pages.

Reads a JSON array of image paths from stdin and prints a JSON array of
64-bit dHash hex strings (or null for unreadable images). The review service
uses the hashes only to *suggest* similar pages; nothing is excluded until the
user confirms each suggestion.
"""
from __future__ import annotations

import json
import sys

from PIL import Image


def dhash(path: str) -> str | None:
    try:
        with Image.open(path) as source:
            image = source.convert("L").resize((9, 8), Image.Resampling.LANCZOS)
    except (OSError, ValueError):
        return None
    pixels = list(image.getdata())
    value = 0
    for row in range(8):
        for col in range(8):
            value = (value << 1) | (1 if pixels[row * 9 + col] > pixels[row * 9 + col + 1] else 0)
    return f"{value:016x}"


def main() -> None:
    paths = json.loads(sys.stdin.read() or "[]")
    print(json.dumps([dhash(str(path)) for path in paths]))


if __name__ == "__main__":
    main()
