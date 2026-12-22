"""Export clustered course slides to per-chapter images, PDFs and Markdown."""

from __future__ import annotations

import argparse
import json
import shutil
import sys
import zipfile
from pathlib import Path

from PIL import Image, ImageDraw

if __package__:
    from .image_pdf import write_image_pdf
else:
    sys.path.insert(0, str(Path(__file__).resolve().parent))
    from image_pdf import write_image_pdf

try:
    sys.stdout.reconfigure(encoding="utf-8")
except Exception:
    pass


def safe_name(value: str, fallback: str) -> str:
    text = "".join(c if c.isalnum() or c in "-_ ." else "_" for c in str(value or ""))
    return text.strip(" .") or fallback


def export(slides_file: Path, out: Path, layout: str = "original", image_zip: bool = False) -> dict:
    payload = json.loads(slides_file.read_text(encoding="utf-8"))
    slides = payload if isinstance(payload, list) else payload.get("slides", [])
    out.mkdir(parents=True, exist_ok=True)
    chapters: dict[str, list] = {}
    for slide in slides:
        chapter = str(slide.get("chapter") or "未分类")
        chapters.setdefault(chapter, []).append(slide)

    chapter_rows = []
    # The preview is only a manual QA aid. Long recordings sampled at a
    # short interval can contain thousands of pages; putting every page in a
    # single contact sheet creates an enormous JPEG and can make Pillow fail
    # while encoding it. Keep the full page set for the PDFs and cap only the
    # optional preview sheet.
    preview_items = []
    max_preview_items = 240
    all_pdf_images = []
    for chapter_index, (chapter, items) in enumerate(chapters.items(), 1):
        chapter_dir = out / f"{chapter_index:02d}-{safe_name(chapter, 'chapter')}"
        chapter_dir.mkdir(parents=True, exist_ok=True)
        pages = []
        for slide_index, slide in enumerate(sorted(items, key=lambda x: x.get("firstSeen", 0)), 1):
            versions = slide.get("versions", [])
            for version_index, version in enumerate(versions, 1):
                source = Path(version.get("image", ""))
                if not source.is_file():
                    raise FileNotFoundError(f"missing slide image: {source}")
                name = f"{slide_index:03d}-v{version_index}.jpg"
                target = chapter_dir / name
                if layout == "a4":
                    canvas = Image.new("RGB", (1240, 1754), "white")
                    with Image.open(source) as original:
                        image = original.convert("RGB")
                        image.thumbnail((1160, 1674))
                        canvas.paste(image, ((1240 - image.width) // 2, (1754 - image.height) // 2))
                    canvas.save(target, quality=95)
                elif source.resolve() != target.resolve(): shutil.copy2(source, target)
                pages.append({"slideId": slide.get("slideId"), "versionId": version.get("versionId"),
                              "image": name, "firstSeen": version.get("firstSeen"),
                              "occurrences": version.get("occurrences", []),
                              "ocrText": version.get("ocrText", "")})
                if version.get("alternatives"):
                    pages[-1]["alternatives"] = version["alternatives"]
                if len(preview_items) < max_preview_items:
                    preview_items.append((target, f"{chapter} · {slide.get('slideId')}"))
        images = [chapter_dir / p["image"] for p in pages]
        if images:
            write_image_pdf(images, chapter_dir / "slides.pdf")
            all_pdf_images.extend(images)
        lines = [f"# {chapter}", "", "| 页面 | 版本 | 首次出现 | 出现次数 |", "|---|---|---:|---:|"]
        for p in pages:
            lines.append(f"| {p['slideId']} | {p['versionId']} | {p.get('firstSeen', '')} | {len(p['occurrences'])} |")
            if p.get("ocrText"): lines.extend(["", f"**OCR**：{p['ocrText']}"])
            lines.extend(["", f"![{p['versionId']}]({p['image']})", ""])
        (chapter_dir / "index.md").write_text("\n".join(lines), encoding="utf-8")
        chapter_rows.append({"chapter": chapter, "directory": chapter_dir.name, "pages": pages})

    if all_pdf_images:
        if len(chapter_rows) == 1:
            # The chapter file was already checked, including its page count.
            temporary = out / ".course.pdf.tmp"
            try:
                shutil.copyfile(out / chapter_rows[0]["directory"] / "slides.pdf", temporary)
                temporary.replace(out / "course.pdf")
            finally:
                temporary.unlink(missing_ok=True)
        else:
            write_image_pdf(all_pdf_images, out / "course.pdf")

    # A compact contact sheet makes manual QA possible without opening every file.
    if preview_items:
        thumb_w, thumb_h, label_h = 320, 180, 28
        cols = min(4, max(1, len(preview_items)))
        rows = (len(preview_items) + cols - 1) // cols
        sheet = Image.new("RGB", (cols * thumb_w, rows * (thumb_h + label_h)), "white")
        draw = ImageDraw.Draw(sheet)
        for i, (image_path, label) in enumerate(preview_items):
            try:
                with Image.open(image_path) as source:
                    image = source.convert("RGB")
                    image.thumbnail((thumb_w, thumb_h))
                    x = (i % cols) * thumb_w + (thumb_w - image.width) // 2
                    y = (i // cols) * (thumb_h + label_h) + (thumb_h - image.height) // 2
                    sheet.paste(image, (x, y))
                draw.text(((i % cols) * thumb_w + 4,
                           (i // cols) * (thumb_h + label_h) + thumb_h + 5),
                          label[:48], fill="black")
            except (OSError, ValueError):
                continue
        sheet.save(out / "preview.jpg", quality=90)

    if image_zip:
        # Image package in final page order: 0001-<chapter>-<page>.jpg
        target = out / "images.zip"
        temporary = out / ".images.zip.tmp"
        number = 0
        with zipfile.ZipFile(temporary, "w", compression=zipfile.ZIP_STORED) as archive:
            for row in chapter_rows:
                for page in row["pages"]:
                    number += 1
                    archive.write(out / row["directory"] / page["image"], f"{number:04d}-{row['directory']}-{page['image']}")
        temporary.replace(target)

    result = {"source": payload.get("source") if isinstance(payload, dict) else None, "layout": layout, "chapters": chapter_rows}
    (out / "course.json").write_text(json.dumps(result, ensure_ascii=False, indent=2), encoding="utf-8")
    return result


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("slides", type=Path)
    parser.add_argument("--out", type=Path, required=True)
    parser.add_argument("--layout", choices=["original", "a4"], default="original")
    parser.add_argument("--zip", action="store_true", help="also write images.zip in final page order")
    args = parser.parse_args()
    print(json.dumps(export(args.slides, args.out, args.layout, args.zip), ensure_ascii=False))


if __name__ == "__main__":
    main()
