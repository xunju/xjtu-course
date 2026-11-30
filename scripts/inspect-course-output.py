"""Read existing course outputs and render compact QA contact sheets."""
import argparse
import json
from pathlib import Path
from PIL import Image, ImageDraw
from pypdf import PdfReader

parser = argparse.ArgumentParser()
parser.add_argument("state", type=Path)
parser.add_argument("--course", default="32324")
parser.add_argument("--out", type=Path, required=True)
args = parser.parse_args()
state = json.loads(args.state.read_text(encoding="utf-8-sig"))
lessons = {str(v["lessonId"]): v for v in state["lessons"].values()
           if str(v.get("courseId")) == args.course and v.get("status") == "completed"}
args.out.mkdir(parents=True, exist_ok=True)
rows = []
for lid, lesson in sorted(lessons.items(), key=lambda item: item[1]["title"]):
    root = Path(lesson["out"])
    data = json.loads((root / "course.json").read_text(encoding="utf-8"))
    manifest = json.loads((root / "scan" / "manifest-ocr.json").read_text(encoding="utf-8"))
    pages = [root / chapter["directory"] / page["image"] for chapter in data["chapters"] for page in chapter["pages"]]
    reader = PdfReader(root / "course.pdf")
    rows.append({"id": lid, "title": lesson["title"], "pdf": str(root / "course.pdf"),
                 "pages": len(reader.pages), "imagePages": len(pages), "duration": manifest.get("duration"),
                 "candidates": len(manifest["candidates"]),
                 "ocrSkipped": sum(bool(c.get("ocrSkipped")) for c in manifest["candidates"]),
                 "ocrErrors": sum(bool(c.get("ocrError")) for c in manifest["candidates"]),
                 "sampler": manifest.get("sampler"), "images": pages})
for batch in range(0, len(rows), 5):
    subset = rows[batch:batch+5]
    sheet = Image.new("RGB", (1080, len(subset) * 240), "#eef0f3")
    draw = ImageDraw.Draw(sheet)
    for row_index, row in enumerate(subset):
        top = row_index * 240
        draw.text((8, top+4), f"Lesson {row['id']} | {row['pages']} pages | OCR skipped {row['ocrSkipped']}/{row['candidates']}", fill="black")
        if row["images"]:
            selected = [0, len(row["images"]) // 2, len(row["images"]) - 1]
            for col, page_index in enumerate(selected):
                with Image.open(row["images"][page_index]) as source:
                    thumb = source.convert("RGB")
                    thumb.thumbnail((352, 194))
                    sheet.paste(thumb, (col*360 + 4, top+25))
                draw.text((col*360+4, top+220), f"PDF page {page_index+1}", fill="black")
    sheet.save(args.out / f"contact-{batch//5+1:02d}.jpg", quality=90)
report = [{k: v for k, v in row.items() if k != "images"} for row in rows]
(args.out / "inspection.json").write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")
print(json.dumps({"lessons": len(rows), "pages": sum(r["pages"] for r in rows),
                  "mismatches": [r["id"] for r in rows if r["pages"] != r["imagePages"]],
                  "ocrErrors": sum(r["ocrErrors"] for r in rows), "out": str(args.out)}, ensure_ascii=False))
