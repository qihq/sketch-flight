"""彩绘飞翔 · PWA 图标生成脚本

用途：生成 public/icons 下的 192/512 应用图标与 180 的 apple-touch-icon。
设计：晴空渐变圆角方块 + 白色纸飞机（与首屏视觉一致）。
运行：python scripts/gen_icons.py
"""

from __future__ import annotations

import sys
from pathlib import Path

from PIL import Image, ImageDraw

# Windows 控制台默认可能是 cp1252/cp936，强制用 UTF-8 输出，避免中文报错
if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")

# 输出目录：web/public/icons
ROOT = Path(__file__).resolve().parent.parent
OUT_DIR = ROOT / "public" / "icons"

# 晴空渐变（与首屏背景同色系）
TOP_COLOR = (2, 132, 199)      # #0284c7
BOTTOM_COLOR = (125, 211, 252) # #7dd3fc
SS = 4  # 超采样倍数，保证圆角与斜边平滑

# 纸飞机多边形（归一化坐标 0~1，指向右上）
UPPER_WING = [(0.14, 0.44), (0.88, 0.20), (0.46, 0.56)]
LOWER_WING = [(0.46, 0.56), (0.88, 0.20), (0.56, 0.84)]


def make_gradient(size: int) -> Image.Image:
    """生成自上而下的线性渐变图层。"""
    grad = Image.new("RGB", (1, size))
    px = grad.load()
    for y in range(size):
        t = y / max(size - 1, 1)
        px[0, y] = (
            round(TOP_COLOR[0] + (BOTTOM_COLOR[0] - TOP_COLOR[0]) * t),
            round(TOP_COLOR[1] + (BOTTOM_COLOR[1] - TOP_COLOR[1]) * t),
            round(TOP_COLOR[2] + (BOTTOM_COLOR[2] - TOP_COLOR[2]) * t),
        )
    return grad.resize((size, size), Image.BICUBIC)


def scale_points(points: list[tuple[float, float]], size: int) -> list[tuple[float, float]]:
    return [(x * size, y * size) for x, y in points]


def make_icon(size: int) -> Image.Image:
    big = size * SS
    canvas = Image.new("RGBA", (big, big), (0, 0, 0, 0))

    # 1) 圆角矩形遮罩
    radius = int(big * 0.22)
    mask = Image.new("L", (big, big), 0)
    ImageDraw.Draw(mask).rounded_rectangle((0, 0, big - 1, big - 1), radius=radius, fill=255)

    # 2) 渐变底
    gradient = make_gradient(big).convert("RGBA")
    canvas.paste(gradient, (0, 0), mask)

    # 3) 左上角高光，让图标更有体积感
    glow = Image.new("RGBA", (big, big), (0, 0, 0, 0))
    ImageDraw.Draw(glow).ellipse(
        (-int(big * 0.35), -int(big * 0.55), int(big * 0.85), int(big * 0.45)),
        fill=(255, 255, 255, 46),
    )
    canvas.alpha_composite(Image.composite(glow, Image.new("RGBA", (big, big), (0, 0, 0, 0)), mask))

    # 4) 纸飞机：两层多边形做出折纸明暗
    draw = ImageDraw.Draw(canvas)
    draw.polygon(scale_points(UPPER_WING + [(0.46, 0.56)], big), fill=(255, 255, 255, 255))
    draw.polygon(scale_points(LOWER_WING, big), fill=(255, 255, 255, 205))
    # 机身的细高光线
    draw.line(scale_points([(0.88, 0.20), (0.46, 0.56)], big), fill=(255, 255, 255, 235), width=max(2, int(big * 0.012)))

    # 5) 降采样并裁剪为圆角
    icon = canvas.resize((size, size), Image.LANCZOS)
    final_mask = Image.new("L", (size, size), 0)
    ImageDraw.Draw(final_mask).rounded_rectangle(
        (0, 0, size - 1, size - 1), radius=int(size * 0.22), fill=255
    )
    out = Image.new("RGBA", (size, size), (0, 0, 0, 0))
    out.paste(icon, (0, 0), final_mask)
    return out


def main() -> None:
    OUT_DIR.mkdir(parents=True, exist_ok=True)
    targets = {
        "icon-192.png": 192,
        "icon-512.png": 512,
        "apple-touch-icon.png": 180,
    }
    for filename, size in targets.items():
        img = make_icon(size)
        path = OUT_DIR / filename
        img.save(path, format="PNG", optimize=True)
        print(f"生成 {path.relative_to(ROOT)}  {size}x{size}  {path.stat().st_size} bytes")

    # 圆角信息自检（仅提示，不阻断）
    print(f"图标生成完成：{len(targets)} 个，输出目录 {OUT_DIR.relative_to(ROOT)}")


if __name__ == "__main__":
    main()
