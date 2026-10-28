"""
学习通课程助手 —— 图标生成

    python tools/make_icons.py

为什么要有这个脚本：manifest.json 里声明了 icons/icon16.png 等三个文件，
只要文件不存在，Chrome/Edge 会**直接拒绝加载整个扩展**（而且不报错，
表现就是"插件装上了但什么都不干"）。所以图标不是装饰，是必需文件。

设计：蓝色渐变圆角方块 + 白色播放三角（课程视频语义），
所有尺寸都用 8 倍超采样再 LANCZOS 缩小，保证 16px 下依然干净。
"""
import os

from PIL import Image, ImageDraw

OUT_DIR = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "icons")
SIZES = [16, 48, 128]
SS = 8  # 超采样倍数

TOP = (59, 130, 246)     # #3b82f6
BOTTOM = (29, 78, 216)   # #1d4ed8


def gradient(size):
    """竖直线性渐变。"""
    img = Image.new("RGB", (1, size))
    px = img.load()
    for y in range(size):
        t = y / max(1, size - 1)
        px[0, y] = tuple(int(TOP[i] + (BOTTOM[i] - TOP[i]) * t) for i in range(3))
    return img.resize((size, size), Image.BILINEAR)


def rounded_mask(size, radius_ratio=0.22):
    mask = Image.new("L", (size, size), 0)
    d = ImageDraw.Draw(mask)
    r = int(size * radius_ratio)
    d.rounded_rectangle([0, 0, size - 1, size - 1], radius=r, fill=255)
    return mask


def make(size):
    S = size * SS
    base = Image.new("RGBA", (S, S), (0, 0, 0, 0))

    # 背景：渐变 + 圆角遮罩
    grad = gradient(S).convert("RGBA")
    grad.putalpha(rounded_mask(S))
    base = Image.alpha_composite(base, grad)

    # 前景：白色播放三角，居中偏右一点（视觉重心更稳）
    d = ImageDraw.Draw(base)
    cx, cy = 0.52, 0.50
    w, h = 0.34, 0.40
    tri = [
        ((cx - w / 2), (cy - h / 2)),
        ((cx - w / 2), (cy + h / 2)),
        ((cx + w / 2), cy),
    ]
    d.polygon([(x * S, y * S) for x, y in tri], fill=(255, 255, 255, 255))

    return base.resize((size, size), Image.LANCZOS)


def main():
    os.makedirs(OUT_DIR, exist_ok=True)
    for s in SIZES:
        img = make(s)
        path = os.path.join(OUT_DIR, "icon%d.png" % s)
        img.save(path, "PNG")
        print("wrote %s  (%dx%d, %d bytes)" % (path, s, s, os.path.getsize(path)))


if __name__ == "__main__":
    main()
