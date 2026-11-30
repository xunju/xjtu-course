"""Render a course Markdown note as a readable A4 PDF using Pillow.

The desktop bundle already carries Pillow for OCR/PDF work.  Keeping this
renderer on that dependency avoids adding a second PDF stack to the portable
runtime.  Text is intentionally rasterized: the result is stable across
Windows installations and supports Chinese fonts from the local system.
"""

from __future__ import annotations

import argparse
import os
import sys
from pathlib import Path
from typing import Iterable

from PIL import Image, ImageDraw, ImageFont


PAGE_SIZE = (1240, 1754)  # A4 at approximately 150 DPI
MARGIN_X = 92
TOP_MARGIN = 92
BOTTOM_MARGIN = 86
TEXT_COLOR = (35, 39, 47)
MUTED_COLOR = (95, 103, 115)
RULE_COLOR = (220, 224, 230)
CODE_BG = (245, 247, 250)


def find_font(size: int, *, mono: bool = False) -> ImageFont.FreeTypeFont | ImageFont.ImageFont:
    windows = Path(os.environ.get("SystemRoot", "C:/Windows")) / "Fonts"
    runtime_font = Path(sys.executable).resolve().parent.parent / "fonts" / "NotoSansCJKsc-Regular.otf"
    cjk_fonts = (
        (runtime_font, 0),
        (windows / "msyh.ttc", 0),
        (windows / "msyh.ttf", 0),
        (windows / "simhei.ttf", 0),
        (windows / "simsun.ttc", 0),
        (Path("/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc"), 2),
    )
    for path, index in cjk_fonts:
        if path.is_file():
            try:
                return ImageFont.truetype(str(path), size=size, index=index)
            except OSError:
                continue
    candidates = (
        ["consola.ttf", "cour.ttf", "DejaVuSansMono.ttf"]
        if mono
        else ["arial.ttf", "DejaVuSans.ttf"]
    )
    for name in candidates:
        paths = [windows / name, Path("/usr/share/fonts/truetype/dejavu") / name]
        for path in paths:
            if path.is_file():
                try:
                    return ImageFont.truetype(str(path), size=size)
                except OSError:
                    continue
    return ImageFont.load_default()


def text_width(draw: ImageDraw.ImageDraw, text: str, font: ImageFont.ImageFont) -> float:
    try:
        return float(draw.textlength(text, font=font))
    except AttributeError:
        box = draw.textbbox((0, 0), text, font=font)
        return float(box[2] - box[0])


def wrap_text(draw: ImageDraw.ImageDraw, text: str, font: ImageFont.ImageFont, width: int) -> list[str]:
    text = text.expandtabs(4)
    if not text:
        return [""]
    lines: list[str] = []
    current = ""
    for char in text:
        candidate = current + char
        if current and text_width(draw, candidate, font) > width:
            lines.append(current)
            current = char
        else:
            current = candidate
    if current:
        lines.append(current)
    return lines or [""]


def markdown_blocks(markdown: str) -> Iterable[tuple[str, str, int]]:
    """Yield (kind, content, level) tuples with a small Markdown subset."""

    in_code = False
    for raw in markdown.replace("\r\n", "\n").replace("\r", "\n").split("\n"):
        line = raw.rstrip()
        if line.strip().startswith(("```", "~~~")):
            in_code = not in_code
            continue
        if in_code:
            yield ("code", line, 0)
            continue
        if not line.strip():
            yield ("blank", "", 0)
            continue
        if line.startswith("#"):
            hashes = len(line) - len(line.lstrip("#"))
            if 1 <= hashes <= 6 and line[hashes:hashes + 1] == " ":
                yield ("heading", line[hashes + 1:].strip(), hashes)
                continue
        if line.lstrip().startswith(">"):
            yield ("quote", line.lstrip()[1:].strip(), 0)
            continue
        stripped = line.lstrip()
        if stripped.startswith("- ") or stripped.startswith("* ") or stripped.startswith("+ "):
            yield ("bullet", stripped[2:].strip(), 0)
            continue
        if len(stripped) > 2 and stripped[0].isdigit() and ". " in stripped[:5]:
            marker, body = stripped.split(". ", 1)
            if marker.isdigit():
                yield ("number", body.strip(), int(marker))
                continue
        yield ("text", line.strip(), 0)


def render(markdown: str, output: Path, title: str = "课程笔记") -> None:
    output.parent.mkdir(parents=True, exist_ok=True)
    pages: list[Image.Image] = []
    page = Image.new("RGB", PAGE_SIZE, "white")
    draw = ImageDraw.Draw(page)
    y = TOP_MARGIN
    page_number = 1
    body_width = PAGE_SIZE[0] - (2 * MARGIN_X)
    fonts = {
        "heading1": find_font(38),
        "heading2": find_font(31),
        "heading3": find_font(26),
        "text": find_font(23),
        "quote": find_font(21),
        "code": find_font(19, mono=True),
    }

    def line_height(font: ImageFont.ImageFont) -> int:
        box = draw.textbbox((0, 0), "课程Ag", font=font)
        return max(24, box[3] - box[1] + 10)

    def footer() -> None:
        draw.line((MARGIN_X, PAGE_SIZE[1] - 58, PAGE_SIZE[0] - MARGIN_X, PAGE_SIZE[1] - 58), fill=RULE_COLOR, width=1)
        footer_font = find_font(16)
        draw.text((MARGIN_X, PAGE_SIZE[1] - 45), title, fill=MUTED_COLOR, font=footer_font)
        page_label = f"{page_number}"
        box = draw.textbbox((0, 0), page_label, font=footer_font)
        draw.text((PAGE_SIZE[0] - MARGIN_X - (box[2] - box[0]), PAGE_SIZE[1] - 45), page_label, fill=MUTED_COLOR, font=footer_font)

    def new_page() -> None:
        nonlocal page, draw, y, page_number
        footer()
        pages.append(page)
        page_number += 1
        page = Image.new("RGB", PAGE_SIZE, "white")
        draw = ImageDraw.Draw(page)
        y = TOP_MARGIN

    def ensure_room(height: int) -> None:
        nonlocal y
        if y + height > PAGE_SIZE[1] - BOTTOM_MARGIN:
            new_page()

    for kind, content, level in markdown_blocks(markdown):
        if kind == "blank":
            y += 15
            continue
        if kind == "heading":
            font = fonts.get(f"heading{min(level, 3)}", fonts["heading3"])
            spacing = line_height(font) + 9
            ensure_room(spacing + 8)
            draw.text((MARGIN_X, y), content, fill=TEXT_COLOR, font=font)
            y += spacing
            continue
        if kind == "code":
            font = fonts["code"]
            wrapped = wrap_text(draw, content, font, body_width - 28)
            block_height = line_height(font) * len(wrapped) + 16
            ensure_room(block_height)
            draw.rounded_rectangle((MARGIN_X, y - 4, PAGE_SIZE[0] - MARGIN_X, y + block_height - 4), radius=7, fill=CODE_BG)
            for line in wrapped:
                draw.text((MARGIN_X + 14, y + 4), line, fill=TEXT_COLOR, font=font)
                y += line_height(font)
            y += 12
            continue

        font = fonts["text"] if kind in ("text", "bullet", "number") else fonts["quote"]
        indent = 0
        prefix = ""
        if kind == "bullet":
            prefix, indent = "• ", 28
        elif kind == "number":
            prefix, indent = f"{level}. ", 36
        elif kind == "quote":
            prefix, indent = "│ ", 22
        wrapped = wrap_text(draw, prefix + content, font, body_width - indent)
        block_height = line_height(font) * len(wrapped)
        ensure_room(block_height + 4)
        for index, line in enumerate(wrapped):
            x = MARGIN_X + (indent if index else 0)
            fill = MUTED_COLOR if kind == "quote" else TEXT_COLOR
            draw.text((x, y), line, fill=fill, font=font)
            y += line_height(font)
        y += 4

    footer()
    pages.append(page)
    pages[0].save(output, "PDF", resolution=150.0, save_all=True, append_images=pages[1:])


def main() -> None:
    parser = argparse.ArgumentParser(description="Render course Markdown notes to PDF")
    parser.add_argument("markdown", type=Path)
    parser.add_argument("output", type=Path)
    parser.add_argument("--title", default="课程笔记")
    args = parser.parse_args()
    render(args.markdown.read_text(encoding="utf-8"), args.output, args.title)


if __name__ == "__main__":
    main()
