"""Merge validated lesson PDFs into one course PDF in explicit lesson order."""
from __future__ import annotations
import argparse
import json
import os
import re
import sys
from pathlib import Path
from pypdf import PdfReader, PdfWriter

def natural(path: Path):
    return [int(x) if x.isdigit() else x.lower() for x in re.split(r"(\d+)", str(path))]

def lesson_source(lesson: Path, index: int) -> tuple[Path, Path]:
    """Return the audited (course.json, course.pdf) pair for one lesson.

    When the user edited the page review manifest, the reviewed export is the
    final lesson PDF. An export older than the latest review revision is
    rejected: unexported edits must never silently fall back to the original
    automatic PDF, and unconfirmed pages must not enter the course PDF.
    """
    manifest_path = lesson / "review-manifest.json"
    export_dir = lesson / "review-export"
    if manifest_path.is_file():
        manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
        revision = int(manifest.get("revision") or 0)
        meta_path = export_dir / "review-export.json"
        meta = json.loads(meta_path.read_text(encoding="utf-8")) if meta_path.is_file() else None
        if meta is not None and int(meta.get("revision") or 0) == revision:
            return export_dir / "course.json", export_dir / "course.pdf"
        if revision > 0:
            raise RuntimeError(f"第 {index} 节有尚未导出的页面校对修改（第 {revision} 次修改），请先在“页面校对”中导出 PDF 再合并：{lesson.name}")
    return lesson / "course.json", lesson / "course.pdf"


def merge(root: Path, output: Path, lesson_dirs: list[Path]):
    """Append validated lesson PDFs in the explicit course order.

    The previous implementation decoded every JPG page into RAM and globally
    sorted image paths. That could consume several GB and silently reorder or
    omit lessons. Each lesson's audited PDF is now validated and appended as a
    compressed PDF stream, avoiding decoded page images, and the caller's order is
    preserved.
    """
    if not lesson_dirs:
        raise RuntimeError("no audited lesson outputs found")
    if len(set(lesson_dirs)) != len(lesson_dirs):
        raise RuntimeError("duplicate lesson output directory in merge manifest")
    writer = PdfWriter()
    total_pages = 0
    for index, lesson in enumerate(lesson_dirs, 1):
        course_json, course_pdf = lesson_source(lesson, index)
        if not course_json.is_file() or not course_pdf.is_file():
            raise RuntimeError(f"lesson {index} is missing course.json or course.pdf: {lesson}")
        data = json.loads(course_json.read_text(encoding="utf-8"))
        expected = sum(len(chapter.get("pages", [])) for chapter in data.get("chapters", []))
        if expected <= 0:
            raise RuntimeError(f"lesson {index} has no exported pages: {lesson}")
        reader = PdfReader(str(course_pdf), strict=False)
        actual = len(reader.pages)
        if actual != expected:
            raise RuntimeError(f"lesson {index} PDF page mismatch: expected {expected}, got {actual}: {course_pdf}")
        writer.append(str(course_pdf))
        total_pages += actual
    output.parent.mkdir(parents=True, exist_ok=True)
    temporary = output.with_name(f".{output.name}.tmp")
    try:
        with temporary.open("wb") as stream:
            writer.write(stream)
        os.replace(temporary, output)
    finally:
        if temporary.exists():
            temporary.unlink()
    return total_pages

def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("root", type=Path)
    parser.add_argument("output", type=Path)
    parser.add_argument("--lessons-json", type=Path)
    args = parser.parse_args()
    # Lesson outputs may be grouped below a sampling variant directory so
    # changing interval/threshold never reuses an older export. Recursing here
    # keeps course-level merging compatible with both the legacy flat layout
    # and the variant layout.
    if args.lessons_json:
        lessons = [Path(value).resolve() for value in json.loads(args.lessons_json.read_text(encoding="utf-8"))]
        if any(not path.is_relative_to(args.root.resolve()) for path in lessons):
            raise RuntimeError("lesson outside course output directory")
    else:
        lessons = sorted([p.parent for p in args.root.rglob("course.json")], key=natural)
    # An explicit manifest already defines course order; do not sort it by path.
    print(json.dumps({"output": str(args.output), "pages": merge(args.root, args.output, lessons)}, ensure_ascii=False))

if __name__ == "__main__":
    # The desktop process reads CLI output as UTF-8 on every platform.
    sys.stdout.reconfigure(encoding="utf-8")
    sys.stderr.reconfigure(encoding="utf-8")
    main()
