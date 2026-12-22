#!/usr/bin/env python3
"""Rebuild the self-hosted site font subsets and their coverage manifest.

Requires Python 3.11+, fonttools and brotli:

    python3 -m pip install fonttools brotli
    python3 apps/site/fonts/rebuild.py

The script downloads the upstream variable fonts into a temporary cache,
subsets them to the characters used by apps/site/copy.tsx and Site.tsx, writes
the WOFF2 files in this directory, and verifies that every requested glyph is
present before writing coverage.json.
"""

from __future__ import annotations

import json
import subprocess
import sys
import tempfile
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parents[3]
SITE = ROOT / "apps" / "site"
FONTS = SITE / "fonts"
CACHE = Path(tempfile.gettempdir()) / "cospace-site-fonts"
UA = "cospace-site-fonts/1.0"

FONT_SPECS = [
    {
        "output": "noto-serif-sc-700-900.woff2",
        "source": "NotoSerifSC-var.ttf",
        "url": "https://raw.githubusercontent.com/google/fonts/main/ofl/notoserifsc/NotoSerifSC%5Bwght%5D.ttf",
        "text": "all",
        "coverage": "serif",
    },
    {
        "output": "noto-sans-sc-400-600.woff2",
        "source": "NotoSansSC-var.ttf",
        "url": "https://raw.githubusercontent.com/google/fonts/main/ofl/notosanssc/NotoSansSC%5Bwght%5D.ttf",
        "text": "all",
        "coverage": "sans",
    },
    {
        "output": "jetbrains-mono-400-700.woff2",
        "source": "JetBrainsMono-var.ttf",
        "url": "https://raw.githubusercontent.com/google/fonts/main/ofl/jetbrainsmono/JetBrainsMono%5Bwght%5D.ttf",
        "text": "ascii",
        "coverage": "mono",
    },
    {
        "output": "inter-tight-400-800.woff2",
        "source": "InterTight-var.ttf",
        "url": "https://raw.githubusercontent.com/google/fonts/main/ofl/intertight/InterTight%5Bwght%5D.ttf",
        "text": "CoSpace",
        "coverage": "ui",
    },
]


def fail(message: str) -> None:
    raise SystemExit(f"font rebuild: {message}")


def source_text() -> str:
    text = (SITE / "copy.tsx").read_text(encoding="utf-8") + (SITE / "Site.tsx").read_text(
        encoding="utf-8"
    )
    characters = {character for character in text if character.isprintable() and character not in "\r\n\t"}
    # The English hero lead uses a non-breaking space after a hidden line break.
    characters.add("\u00a0")
    return "".join(sorted(characters))


def download(source: str, target: Path) -> Path:
    CACHE.mkdir(parents=True, exist_ok=True)
    if target.exists() and target.stat().st_size > 0:
        return target
    request = urllib.request.Request(source, headers={"User-Agent": UA})
    with urllib.request.urlopen(request, timeout=120) as response, target.open("wb") as output:
        output.write(response.read())
    return target


def covered_characters(path: Path) -> str:
    from fontTools.ttLib import TTFont

    font = TTFont(path)
    codepoints: set[int] = set()
    for table in font["cmap"].tables:
        codepoints.update(table.cmap.keys())
    return "".join(
        sorted(
            chr(codepoint)
            for codepoint in codepoints
            if chr(codepoint).isprintable() or codepoint == 0xA0
        )
    )


def main() -> None:
    try:
        import fontTools  # noqa: F401
    except ModuleNotFoundError:
        fail("install fonttools and brotli (python3 -m pip install fonttools brotli)")

    text_all = source_text()
    text_by_key = {
        "all": text_all,
        "ascii": "".join(character for character in text_all if ord(character) < 128),
        "CoSpace": "CoSpace",
    }
    coverage: dict[str, str] = {}

    with tempfile.TemporaryDirectory(prefix="cospace-site-fonts-") as temporary:
        temporary_path = Path(temporary)
        for spec in FONT_SPECS:
            source = download(spec["url"], CACHE / spec["source"])
            characters = text_by_key[spec["text"]]
            text_file = temporary_path / f"{spec['coverage']}.txt"
            text_file.write_text(characters, encoding="utf-8")
            output = FONTS / spec["output"]
            subprocess.run(
                [
                    sys.executable,
                    "-m",
                    "fontTools.subset",
                    str(source),
                    f"--text-file={text_file}",
                    "--flavor=woff2",
                    f"--output-file={output}",
                    "--layout-features=*",
                    "--no-hinting",
                ],
                check=True,
            )
            actual = covered_characters(output)
            missing = [character for character in characters if character not in actual]
            if missing:
                fail(f"{spec['output']} is missing {len(missing)} requested character(s): {missing[:20]!r}")
            coverage[spec["coverage"]] = actual

    (FONTS / "coverage.json").write_text(
        json.dumps(coverage, ensure_ascii=False, indent=2) + "\n", encoding="utf-8"
    )
    print("font rebuild: wrote", ", ".join(spec["output"] for spec in FONT_SPECS), "and coverage.json")


if __name__ == "__main__":
    main()
