#!/usr/bin/env python3
"""Tải woff2 (subset vietnamese + latin) cho web UI và sinh @font-face local.

Nguồn: Google Fonts css2 API (SIL OFL 1.1 cho cả 6 family). Font được lưu
thành file trong web/fonts/ và css sinh ra (urls đã rewrite thành đường dẫn
local) được nối vào cuối web/app.css — phục vụ yêu cầu offline-first: CSP
(S15) chỉ cho phép font-src 'self', không được load font từ mạng.

Ngoại lệ Caveat: css2 API không trả subset vietnamese cho Caveat, nên tải
TTF biến thể gốc từ repo google/fonts rồi tự instantiate 2 weight + subset
(fontTools) — glyph Việt nằm trong file gốc.

Dùng:    python scripts/fetch-webfonts.py  (từ thư mục gốc repo)
Yêu cầu: pip install fonttools brotli; cần mạng khi chạy.
"""

import io
import re
import sys
import urllib.request
from pathlib import Path

from fontTools import subset
from fontTools.ttLib import TTFont
from fontTools.varLib.instancer import instantiateVariableFont

CSS2_URL = (
    "https://fonts.googleapis.com/css2?"
    "family=Alex+Brush"
    "&family=Caveat:wght@600;700"
    "&family=Dancing+Script:wght@600;700"
    "&family=Great+Vibes"
    "&family=Montserrat:wght@600;700;800"
    "&family=Pacifico"
    "&display=swap"
)
CAVEAT_TTF_URL = "https://raw.githubusercontent.com/google/fonts/main/ofl/caveat/Caveat%5Bwght%5D.ttf"
CAVEAT_WEIGHTS = (600, 700)
UA = ("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
      "(KHTML, like Gecko) Chrome/120.0 Safari/537.36")
KEEP_SUBSETS = {"vietnamese", "latin"}

# Phạm vi ký tự mỗi subset (đồng bộ subset-font.py — Noto watermark).
RANGES_LATIN = [(0x20, 0x7E), (0xA0, 0xFF), (0x2010, 0x2027), (0x2030, 0x2030)]
RANGES_VIET = [(0x100, 0x17F), (0x1A0, 0x1B0), (0x300, 0x36F), (0x1EA0, 0x1EF9), (0x20AB, 0x20AB)]
# Unicode-range chuẩn mà Google Fonts dùng cho 2 subset này (dùng trong css).
URANGE_LATIN = ("U+0000-00FF, U+0131, U+0152-0153, U+02BB-02BC, U+02C6, U+02DA, U+02DC, "
                "U+0304, U+0308, U+0329, U+2000-206F, U+20AC, U+2122, U+2191, U+2193, "
                "U+2212, U+2215, U+FEFF, U+FFFD")
URANGE_VIET = ("U+0102-0103, U+0110-0111, U+0128-0129, U+0168-0169, U+01A0-01A1, "
               "U+01AF-01B0, U+0300-0301, U+0303-0304, U+0308-0309, U+0323, U+0329, "
               "U+1EA0-1EF9, U+20AB")


def fetch(url: str) -> bytes:
    req = urllib.request.Request(url, headers={"User-Agent": UA})
    with urllib.request.urlopen(req, timeout=60) as r:
        return r.read()


def make_caveat(fonts_dir: Path, kept: list) -> None:
    """Caveat: TTF biến thể → instance theo weight → subset → woff2."""
    raw = fetch(CAVEAT_TTF_URL)
    for weight in CAVEAT_WEIGHTS:
        for subset_name, ranges in (("latin", RANGES_LATIN), ("vietnamese", RANGES_VIET)):
            font = TTFont(io.BytesIO(raw))
            instantiateVariableFont(font, {"wght": weight}, inplace=True)
            opts = subset.Options()
            opts.flavor = "woff2"
            ss = subset.Subsetter(opts)
            ss.populate(unicodes=[cp for a, b in ranges for cp in range(a, b + 1)])
            ss.subset(font)
            fname = f"caveat-{weight}-{subset_name}.woff2"
            font.save(str(fonts_dir / fname))
            kept.append(f"Caveat {weight} {subset_name} (tự subset): {len(fonts_dir.joinpath(fname).read_bytes())/1024:.1f} KB")


def caveat_css_block() -> list:
    blocks = []
    for weight in CAVEAT_WEIGHTS:
        for subset_name, urange in (("vietnamese", URANGE_VIET), ("latin", URANGE_LATIN)):
            body = (f"\n  font-family: 'Caveat';\n  font-style: normal;\n  font-weight: {weight};\n"
                    f"  font-display: swap;\n  src: url(fonts/caveat-{weight}-{subset_name}.woff2) format('woff2');")
            blocks.append(f"/* {subset_name} */\n@font-face {{{body}\n  unicode-range: {urange};\n}}")
    return blocks


def main() -> None:
    root = Path(__file__).resolve().parent.parent
    fonts_dir = root / "web" / "fonts"
    fonts_dir.mkdir(exist_ok=True)

    css = fetch(CSS2_URL).decode("utf-8")
    pattern = re.compile(
        r"/\*\s*(?P<subset>[\w-]+)\s*\*/\s*"
        r"@font-face\s*\{(?P<body>.*?)\}\s*",
        re.S,
    )
    kept, out_css = [], ["/* Font tự host — Sinh bằng scripts/fetch-webfonts.py, đừng sửa tay.",
                         "   Nguồn: Google Fonts, giấy phép SIL OFL 1.1 (xem web/fonts/LICENSE.md). */"]
    seen_urls = {}
    for m in pattern.finditer(css):
        subset_name = m.group("subset")
        if subset_name not in KEEP_SUBSETS:
            continue
        body = m.group("body")
        fam = re.search(r"font-family:\s*'([^']+)'", body).group(1)
        if fam == "Caveat":  # Caveat xử lý riêng ở dưới (css2 thiếu subset Việt)
            continue
        weight = re.search(r"font-weight:\s*(\d+)", body).group(1)
        url = re.search(r"src:\s*url\(([^)]+)\)", body).group(1)
        urange = re.search(r"unicode-range:\s*([^;]+);", body).group(1).strip()

        slug = fam.lower().replace(" ", "-")
        fname = f"{slug}-{weight}-{subset_name}.woff2"
        if url not in seen_urls:  # cùng family/weight/subset dùng chung 1 file
            data = fetch(url)
            (fonts_dir / fname).write_bytes(data)
            seen_urls[url] = fname
            kept.append(f"{fam} {weight} {subset_name}: {len(data)/1024:.1f} KB")
        fname = seen_urls[url]
        # Rewrite CẢ url lẫn format() gốc — để lại format() cũ sẽ sinh
        # `format('woff2') format('woff2')` → descriptor src invalid →
        # Chromium bỏ cả @font-face.
        local_body = re.sub(
            r"src:\s*url\([^)]+\)(\s*format\([^)]+\))?",
            f"src: url(fonts/{fname}) format('woff2')",
            body,
        )
        out_css.append(f"/* {subset_name} */\n@font-face {{{local_body}\n}}")

    # Caveat: tự subset từ TTF gốc vì css2 không trả subset vietnamese.
    make_caveat(fonts_dir, kept)
    out_css.extend(caveat_css_block())

    css_path = root / "web" / "app.css"
    css_text = css_path.read_text(encoding="utf-8")
    block = "\n\n".join(out_css)
    marker = "/* ==== Self-hosted webfonts (offline-first) ==== */"
    end_marker = "/* ==== END self-hosted webfonts ==== */"
    header = "/* Font tự host — Sinh bằng scripts/fetch-webfonts.py, đừng sửa tay."
    # Strip section cũ (start có thể là marker hoặc dòng header comment).
    s1, s2 = css_text.find(marker), css_text.find(header)
    start = min(x for x in (s1, s2) if x >= 0) if (s1 >= 0 or s2 >= 0) else -1
    end = css_text.find(end_marker)
    if start >= 0 and end > start:
        css_text = css_text[:start] + css_text[end + len(end_marker):]
    css_text = css_text.rstrip() + "\n\n" + marker + "\n" + block + "\n" + end_marker + "\n"
    css_path.write_text(css_text, encoding="utf-8")

    lic = root / "web" / "fonts" / "LICENSE.md"
    lic.write_text(
        "# Licenses — self-hosted webfonts\n\n"
        "Tất cả 6 family dưới đây được phát hành theo **SIL Open Font License 1.1**\n"
        "(tải qua Google Fonts; bản woff2 subset giữ nguyên dữ liệu glyph):\n\n"
        "- Alex Brush — Copyright (c) 2011, Sudtipos\n"
        "- Caveat — Copyright 2019 The Caveat Project Authors\n"
        "- Dancing Script — Copyright 2010-2021 The Dancing Script Project Authors\n"
        "- Great Vibes — Copyright (c) 2012, Sudtipos\n"
        "- Montserrat — Copyright 2011-2017 The Montserrat Project Authors\n"
        "- Pacifico — Copyright (c) 2011, Fernando Mello\n\n"
        "Văn bản đầy đủ của OFL 1.1: xem `go/pkg/pdfcraft/fonts/OFL.txt` (cùng license).\n",
        encoding="utf-8",
    )
    print(f"Tổng cộng {len(kept)} file woff2; css cập nhật {css_path.name}:")
    for line in kept:
        print("  -", line)


if __name__ == "__main__":
    sys.exit(main())
