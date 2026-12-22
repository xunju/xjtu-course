"""OCR full PPT candidate frames and add text to a slide-scan manifest."""

from __future__ import annotations

import argparse
import json
import os
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from ocr_bridge import _load, _make, _rows, _run  # noqa: E402


def run(manifest_path: Path) -> dict:
    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    try:
        RapidOCR, engine_name = _load()
    except SystemExit as exc:
        raise RuntimeError("OCR engine initialization failed; inspect the bundled Python/OCR runtime") from exc
    # Stable-page selection is visual; OCR adds searchable chapter evidence.
    # Keep the same frame budget and full-resolution recognition crops.
    edge = 960 if manifest.get("pageMode") in ("smart", "full") and engine_name == "rapidocr" else None
    ocr = _make(RapidOCR, engine_name, detection_edge=edge)
    if edge:
        manifest["ocrDetectionMaxEdge"] = edge
    root = manifest_path.parent
    candidates = manifest.get("candidates", [])
    # OCR is uniformly sampled by default. A caller may raise the limit (or
    # set it to 0 for full OCR); skipped text is unknown and must never count
    # as matching empty text.
    try:
        # OCR is supporting evidence for slide matching; the PDF still keeps
        # every visual candidate. A bounded default prevents a long lesson
        # with dozens of candidates from monopolising the local processing pool.
        max_items = max(0, int(os.environ.get("XJTU_OCR_MAX_FRAMES", "24")))
    except ValueError:
        max_items = 0
    if max_items and len(candidates) > max_items:
        selected = {round(i * (len(candidates) - 1) / (max_items - 1)) for i in range(max_items)} if max_items > 1 else {0}
    else:
        selected = set(range(len(candidates)))
    for index, candidate in enumerate(candidates):
        if index not in selected:
            candidate["ocrText"] = ""
            candidate["ocrConfidence"] = 0.0
            candidate["ocrSkipped"] = True
            continue
        try:
            rows = _rows(_run(ocr, engine_name, str(root / candidate["image"])))
            rows = [(text, conf) for _, text, conf in rows if text and conf >= 0.35]
            candidate["ocrText"] = " ".join(text for text, _ in rows).strip()
            candidate["ocrConfidence"] = round(sum(conf for _, conf in rows) / len(rows), 3) if rows else 0.0
        except Exception as exc:  # noqa: BLE001
            candidate["ocrText"] = ""
            candidate["ocrConfidence"] = 0.0
            candidate["ocrError"] = str(exc)[:160]
    output = manifest_path.with_name("manifest-ocr.json")
    output.write_text(json.dumps(manifest, ensure_ascii=False, indent=2), encoding="utf-8")
    return manifest


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("manifest", type=Path)
    args = parser.parse_args()
    result = run(args.manifest)
    print(json.dumps({"output": str(args.manifest.with_name("manifest-ocr.json")),
                      "items": len(result.get("candidates", [])), "engine": "rapidocr"}, ensure_ascii=False))


if __name__ == "__main__":
    main()
