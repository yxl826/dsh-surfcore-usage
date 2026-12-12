# -*- coding: utf-8 -*-
"""
SurfCore Usage 状态卡片渲染器（status-pro 风格 / 悬浮框）
用法: python render.py <json数据文件> <输出png路径>

输入 JSON 由 usage.js 生成：
{
  "date": "2026-11-29",
  "bili": 51717875, "qq": 93590118, "other": 4392280, "total": 149700273,
  "lim": {"bili":50000000,"qq":150000000,"other":20000000,"total":200000000},
  "trend": [{"day":"11-23","total":...}, ...],
  "biliNote": "",
  "device": {"cpu": "...", "cores": 4, "memTotal": ..., "memFree": ..., "uptime": ...},
  "style": {"background": "...", "theme": "dark|light|aero-light|aero-dark",
            "opacity": 0.82, "blur": 18, "accent": "#rrggbb"}
}
"""
import json
import sys
import os
import math
import urllib.request
from urllib.parse import urlparse, unquote
from PIL import Image, ImageDraw, ImageFont, ImageFilter

W = 720          # 卡片内容宽度
PAD = 40
OUT = 38         # 悬浮框外边距（背景露出的部分，越大悬浮感越强）
RADIUS = 30      # 悬浮框圆角

# 默认配色（深色毛玻璃风）—— 主题切换时会覆盖这些全局变量
BG = (18, 22, 34)
CARD = (30, 36, 54)
CARD2 = (38, 45, 66)
WHITE = (236, 240, 250)
SUB = (150, 160, 185)
ACCENT = (108, 92, 231)   # 紫
GREEN = (76, 209, 153)
ORANGE = (255, 176, 59)
RED = (255, 94, 94)
CYAN = (86, 204, 242)
TRACK = (52, 60, 82)

# 折线图固定深色底（不随主题变化）：浅色主题下也保持深色图表，对比更清楚
TREND_BG = (26, 30, 44)
TREND_GRID = (54, 62, 84)
TREND_TRACK = (70, 78, 102)
TREND_FILL = (44, 52, 78)
TREND_LABEL = (150, 160, 185)

# 主题定义：低饱和灰蓝紫（贴近参考图 #606060 / #606080 / #404060）。
# panel 是毛玻璃上叠加的磨砂色，panel_alpha 越低越透（真毛玻璃靠背景模糊透出，不靠纯色盖住）。
# 只保留两套毛玻璃主题：深色 / 浅色（纯色主题已移除）。
THEMES = {
    # light = 默认主题（白色毛玻璃）：深色字压在亮色磨砂上，任何壁纸都读得清
    "light": {"tint": (236, 240, 246), "panel": (252, 253, 255), "text": (18, 24, 40), "sub": (58, 68, 94),
              "accent": (52, 88, 168), "track": (206, 214, 228), "panel_alpha": 0.55},
    # dark = 夜间主题：磨砂层加厚到 0.62，避免壁纸过亮时白字发灰
    "dark":  {"tint": (44, 46, 62), "panel": (30, 32, 46), "text": (255, 255, 255), "sub": (224, 229, 244),
              "accent": (176, 170, 240), "track": (100, 102, 128), "panel_alpha": 0.68},
}
# 兼容旧配置里残留的主题名
THEME_ALIASES = {
    "aero-dark": "dark",
    "aero-light": "light",
    "status-pro": "dark",
}

# 跨平台中文字体候选（按优先级）；自动挑第一个存在的。
FONT_CANDIDATES = [
    "C:/Windows/Fonts/msyh.ttc",       # 微软雅黑
    "C:/Windows/Fonts/msyhbd.ttc",
    "C:/Windows/Fonts/simhei.ttf",     # 黑体
    "C:/Windows/Fonts/simsun.ttc",     # 宋体
    "C:/Windows/Fonts/msjh.ttc",       # 微软雅黑（繁）
    "/System/Library/Fonts/PingFang.ttc",   # macOS
    "/System/Library/Fonts/STHeiti Light.ttc",
    "/usr/share/fonts/truetype/wqy/wqy-microhei.ttc",  # Linux 文泉驿
    "/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc",
    "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",
]


def _pick_font_files():
    normal = None
    bold = None
    for p in FONT_CANDIDATES:
        if os.path.exists(p):
            if normal is None:
                normal = p
            if bold is None and ("bd" in p.lower() or "bold" in p.lower() or "黑" in p):
                bold = p
    if normal is None:
        normal = FONT_CANDIDATES[0]
    if bold is None:
        bold = normal
    return normal, bold


_FONT_NORMAL, _FONT_BOLD = _pick_font_files()


_FONT_CACHE = {}


S = 2   # 超采样倍率：按 2 倍分辨率出图，手机端放大时不发虚、字边无锯齿


class ScaledDraw:
    """把逻辑坐标（720 宽的那套）自动乘以 S 画到高清画布上。

    布局代码仍然全部用逻辑单位书写，textbbox 会再除回 S，
    所以居中/对齐这些计算不用改。
    """

    __slots__ = ("_d", "_s")

    def __init__(self, draw, s):
        self._d = draw
        self._s = s

    def _pt(self, xy):
        s = self._s
        if xy and isinstance(xy[0], (list, tuple)):
            return [(x * s, y * s) for (x, y) in xy]
        return (xy[0] * s, xy[1] * s)

    def _box(self, box):
        s = self._s
        return [box[0] * s, box[1] * s, box[2] * s, box[3] * s]

    def text(self, xy, text, **kw):
        return self._d.text(self._pt(xy), text, **kw)

    def textbbox(self, xy, text, **kw):
        bb = self._d.textbbox(self._pt(xy), text, **kw)
        s = self._s
        return (bb[0] / s, bb[1] / s, bb[2] / s, bb[3] / s)

    def textlength(self, text, **kw):
        """逻辑单位的文本宽度（字体按 size*S 建，这里除回 S 供布局计算）。"""
        return self._d.textlength(text, **kw) / self._s

    def line(self, xy, **kw):
        kw = dict(kw)
        if kw.get("width"):
            kw["width"] = int(round(kw["width"] * self._s))
        return self._d.line(self._pt(xy), **kw)

    def arc(self, box, **kw):
        kw = dict(kw)
        if kw.get("width"):
            kw["width"] = int(round(kw["width"] * self._s))
        return self._d.arc(self._box(box), **kw)

    def ellipse(self, box, **kw):
        kw = dict(kw)
        if kw.get("width"):
            kw["width"] = int(round(kw["width"] * self._s))
        return self._d.ellipse(self._box(box), **kw)

    def rectangle(self, box, **kw):
        kw = dict(kw)
        if kw.get("width"):
            kw["width"] = int(round(kw["width"] * self._s))
        return self._d.rectangle(self._box(box), **kw)

    def rounded_rectangle(self, box, **kw):
        kw = dict(kw)
        if kw.get("width"):
            kw["width"] = int(round(kw["width"] * self._s))
        if kw.get("radius"):
            kw["radius"] = int(round(kw["radius"] * self._s))
        return self._d.rounded_rectangle(self._box(box), **kw)


def font(size, bold=False):
    """字体缓存：同一 (size, bold) 只从磁盘加载一次（反复 truetype 很慢）。"""
    px = max(1, int(round(size * S)))
    key = (px, bool(bold))
    hit = _FONT_CACHE.get(key)
    if hit is not None:
        return hit
    f = None
    for p in ([_FONT_BOLD, _FONT_NORMAL] if bold else [_FONT_NORMAL]):
        try:
            f = ImageFont.truetype(p, px)
            break
        except Exception:
            continue
    if f is None:
        f = ImageFont.load_default()
    _FONT_CACHE[key] = f
    return f


BRAND_STYLE = {
    "AMD":   ((237, 28, 36),  "A"),
    "INTEL": ((0, 104, 181),  "i"),
    "APPLE": ((74, 74, 82),   ""),
    "ARM":   ((0, 148, 190),  "A"),
    "NVIDIA":((118, 185, 0),  "N"),
}


def brand_of(cpu):
    u = str(cpu or "").upper()
    if "AMD" in u:
        return "AMD"
    if "INTEL" in u:
        return "INTEL"
    if "APPLE" in u or "M1" in u or "M2" in u or "M3" in u or "M4" in u:
        return "APPLE"
    if "SNAPDRAGON" in u or "QUALCOMM" in u or "ARM" in u:
        return "ARM"
    return ""


def draw_brand_tile(d, x, y, size, brand):
    """画一个品牌色小块 + 白色字母，作为 CPU 品牌图标。"""
    color, letter = BRAND_STYLE.get(brand, ((128, 132, 158), ""))
    r = max(3, int(size * 0.24))
    d.rounded_rectangle([x, y, x + size, y + size], radius=r, fill=color)
    if brand == "APPLE":
        # 简单白点代表苹果标，避免字母不协调
        pad = size * 0.28
        d.ellipse([x + pad, y + pad, x + size - pad, y + size - pad], fill=(255, 255, 255))
        return
    if letter:
        f = font(max(9, int(round(size * 0.74))), True)
        bb = d.textbbox((0, 0), letter, font=f)
        tw, th = bb[2] - bb[0], bb[3] - bb[1]
        d.text(
            (x + (size - tw) / 2 - bb[0], y + (size - th) / 2 - bb[1] - size * 0.04),
            letter, font=f, fill=(255, 255, 255),
        )


def compact(n):
    n = int(n or 0)
    if n >= 1e8:
        return f"{n/1e8:.2f}亿"
    if n >= 1e4:
        return f"{n/1e4:.1f}万"
    return f"{n:,}"


def fmt_bytes(n):
    """字节数格式化为 B/KB/MB/GB/TB（deviceInfo 的 memTotal/memUsed 是字节）。"""
    n = float(n or 0)
    for unit in ("B", "KB", "MB", "GB", "TB"):
        if abs(n) < 1024 or unit == "TB":
            if unit == "B":
                return f"{int(n)} B"
            return f"{n:.1f} {unit}"
        n /= 1024
    return f"{n:.1f} TB"


def pct(used, limit):
    if not limit or limit <= 0:
        return None
    return used / limit


def color_for(ratio):
    if ratio is None:
        return ACCENT
    if ratio >= 1:
        return RED
    if ratio >= 0.8:
        return ORANGE
    return GREEN


def rounded_bar(draw, x, y, w, h, ratio, color):
    """圆角进度条：底槽 + 填充；超额时填充满并显示溢出色块。"""
    draw.rounded_rectangle([x, y, x + w, y + h], radius=h // 2, fill=TRACK)
    if ratio is None:
        return
    r = min(max(ratio, 0), 1)
    fw = max(h, int(w * r))
    draw.rounded_rectangle([x, y, x + fw, y + h], radius=h // 2, fill=color)
    if ratio > 1:
        # 超额：右端画一段红色警示
        ow = min(int(w * min(ratio - 1, 0.5)), w // 2)
        draw.rounded_rectangle([x + w - ow, y, x + w, y + h], radius=h // 2, fill=RED)


def ring(draw, cx, cy, r, ratio, color, width=14):
    """环形占用图。"""
    box = [cx - r, cy - r, cx + r, cy + r]
    draw.arc(box, start=0, end=360, fill=TRACK, width=width)
    if ratio is None:
        return
    end = -90 + int(360 * min(max(ratio, 0), 1))
    draw.arc(box, start=-90, end=end, fill=color, width=width)


def draw_trend(draw, x, y, w, h, points, color, label_font, sub_color, trend_bg=None, grid=None, track=None, val_color=None):
    """近 7 日用量柱状图（统一深色底板，任何主题下都清晰）。"""
    vals = [int(p.get("total") or 0) for p in points]
    if not vals:
        return
    trend_bg = trend_bg or TREND_BG
    grid = grid or TREND_GRID
    track = track or TREND_TRACK
    val_color = val_color or sub_color

    # 不画任何底板：柱子直接落在面板上，与背景完全融合

    top = max(vals) or 1
    n = len(vals)
    slot = w / n
    bar_w = max(8, slot * 0.52)

    # 横向参考网格
    for g in range(1, 4):
        gy = y + h - (h - 12) * g / 4
        draw.line([(x, gy), (x + w, gy)], fill=grid, width=1)

    # 基线
    draw.line([(x, y + h), (x + w, y + h)], fill=track, width=2)

    for i, v in enumerate(vals):
        cx = x + (i + 0.5) * slot
        bh = max(3.0, (v / top) * (h - 12))
        bx0 = cx - bar_w / 2
        bx1 = cx + bar_w / 2
        by0 = y + h - bh
        # 柱子：圆角矩形（顶部小圆角）
        try:
            draw.rounded_rectangle([bx0, by0, bx1, y + h], radius=min(5, bar_w / 2), fill=color)
        except Exception:
            draw.rectangle([bx0, by0, bx1, y + h], fill=color)
        # 数值标注（只在柱高够时显示，避免糊成一团）
        if bh >= 16:
            txt = compact(v)
            bb = draw.textbbox((0, 0), txt, font=label_font)
            tw = bb[2] - bb[0]
            draw.text((cx - tw / 2, by0 - bb[3] + bb[1] - 4), txt, font=label_font, fill=val_color)
        # 日期标签
        day = str(points[i].get("day") or "")
        bb2 = draw.textbbox((0, 0), day, font=label_font)
        tw2 = bb2[2] - bb2[0]
        tx = max(x, min(cx - tw2 / 2, x + w - tw2))
        draw.text((tx, y + h + 8), day, font=label_font, fill=val_color)


def short_model(name):
    s = str(name or "")
    if "/" in s:
        parts = s.split("/")
        s = parts[-1] if len(parts[-1]) <= 28 else parts[-1][:27] + "…"
    return s if len(s) <= 36 else s[:35] + "…"


def fit_text(draw, text, fnt, max_w):
    s = str(text or "")
    bb = draw.textbbox((0, 0), s, font=fnt)
    if bb[2] - bb[0] <= max_w:
        return s
    lo, hi = 0, len(s)
    while lo < hi:
        mid = (lo + hi + 1) // 2
        cand = s[:mid] + "…"
        bb = draw.textbbox((0, 0), cand, font=fnt)
        if bb[2] - bb[0] <= max_w:
            lo = mid
        else:
            hi = mid - 1
    return s[:lo] + "…"


def compute_blocks(panel, x0, w, radius, split_gap=22, pad_y=16, min_h=40):
    """扫描内容层每一行是否有墨迹，自动切成若干毛玻璃块。

    - 连续有内容的行属于同一组；
    - 两组之间的空白 >= split_gap 才切开（小块内的小间隙不切）；
    - 每块上下各留 pad_y 内边距，保证文字不被边框压住。
    """
    alpha = panel.getchannel("A") if panel.mode == "RGBA" else None
    if alpha is None:
        return []

    Wp, Hp = panel.size
    px = alpha.load()
    row_ink = []
    for y in range(Hp):
        has = 0
        for x in range(0, Wp, 3):        # 隔 3 像素采样，够判断
            if px[x, y] > 8:
                has = 1
                break
        row_ink.append(has)

    # 找出内容行的连续区间
    groups = []
    start = None
    for y, has in enumerate(row_ink):
        if has and start is None:
            start = y
        elif not has and start is not None:
            groups.append((start, y - 1))
            start = None
    if start is not None:
        groups.append((start, len(row_ink) - 1))

    # 合并间距过小的组
    merged = []
    for g in groups:
        if merged and g[0] - merged[-1][1] < split_gap:
            merged[-1] = (merged[-1][0], g[1])
        else:
            merged.append(g)

    # 太矮的组（如单独一行的标题）并到相邻块里，避免出现细条
    def height(g):
        return g[1] - g[0]

    changed = True
    while changed and len(merged) > 1:
        changed = False
        for i, g in enumerate(merged):
            if height(g) >= min_h:
                continue
            if i == 0:
                merged[0:2] = [(g[0], merged[1][1])]
            elif i == len(merged) - 1:
                merged[-2:] = [(merged[-2][0], g[1])]
            else:
                prev_gap = g[0] - merged[i - 1][1]
                next_gap = merged[i + 1][0] - g[1]
                if prev_gap <= next_gap:
                    merged[i - 1:i + 1] = [(merged[i - 1][0], g[1])]
                else:
                    merged[i:i + 2] = [(g[0], merged[i + 1][1])]
            changed = True
            break

    blocks = []
    prev_bottom = None
    for (top, bottom) in merged:
        top = max(0, top - pad_y)
        bottom = min(Hp, bottom + pad_y)
        if prev_bottom is not None:
            top = max(top, prev_bottom + 10)     # 保证块间至少 10px 缝
        if bottom - top < 24:
            continue
        blocks.append((x0, int(top), int(w), int(bottom - top), radius))
        prev_bottom = bottom
    return blocks


DEFAULT_BG_NAME = "大肥鱼竖屏壁纸.jpg"
DEFAULT_BG = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "assets", DEFAULT_BG_NAME)


def _blur_fast(img, radius, downscale=2):
    """低分辨率模糊再放大：高斯模糊是低频效果，半分辨率做几乎无差别，但快 3~4 倍。"""
    radius = float(radius)
    if radius <= 0:
        return img
    w, h = img.size
    ds = max(1, int(downscale))
    sw, sh = max(1, w // ds), max(1, h // ds)
    small = img.resize((sw, sh), Image.BILINEAR)
    small = small.filter(ImageFilter.GaussianBlur(max(0.5, radius / ds)))
    return small.resize((w, h), Image.BILINEAR)


_BG_CACHE_DIR = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "tmp", "bgcache")


def _bg_cache_key(spec, size, blur):
    import hashlib
    s = str(spec or "")
    stamp = ""
    if s and not s.lower().startswith(("http://", "https://")):
        p = s
        if p.lower().startswith("file://"):
            p = unquote(urlparse(p).path)
            if os.name == "nt" and p.startswith("/") and len(p) > 2 and p[2] == ":":
                p = p[1:]
        try:
            st = os.stat(p)
            stamp = f"{st.st_mtime_ns}:{st.st_size}"
        except Exception:
            stamp = "missing"
    raw = f"{s}|{stamp}|{size[0]}x{size[1]}|{blur}"
    return hashlib.sha1(raw.encode("utf-8")).hexdigest()[:20]


def cached_background(spec, size, blur, theme):
    """返回 (底图 RGB, 已模糊 RGB)。命中磁盘缓存时直接读，跳过解码+缩放+模糊。"""
    key = _bg_cache_key(spec, size, blur) + "-" + theme
    try:
        os.makedirs(_BG_CACHE_DIR, exist_ok=True)
    except Exception:
        pass
    sharp_path = os.path.join(_BG_CACHE_DIR, key + "-s.png")
    blur_path = os.path.join(_BG_CACHE_DIR, key + "-b.png")

    if os.path.exists(sharp_path) and os.path.exists(blur_path):
        try:
            return Image.open(sharp_path).convert("RGB"), Image.open(blur_path).convert("RGB")
        except Exception:
            pass

    bg = load_background(spec, size)
    if bg is None:
        bg = make_gradient(size, theme)
    bg = bg.convert("RGB")
    blurred = bg.filter(ImageFilter.GaussianBlur(float(blur))) if blur > 0 else bg
    try:
        bg.save(sharp_path, "PNG", compress_level=0)
        blurred.save(blur_path, "PNG", compress_level=0)
    except Exception:
        pass
    return bg, blurred


def load_background(spec, size):
    """按 file:// / http(s):// / 本地路径加载背景，cover 铺满；失败返回 None。

    spec 为空（用户没上传背景图）时，回落到插件自带的「大肥鱼竖屏壁纸」。
    """
    s = str(spec).strip() if spec else ""
    if not s:
        # 没配背景 → 用自带壁纸；壁纸也缺才回落到渐变
        if os.path.exists(DEFAULT_BG):
            s = DEFAULT_BG
        else:
            return None
    tmp = None
    try:
        if s.lower().startswith("http://") or s.lower().startswith("https://"):
            req = urllib.request.Request(s, headers={"User-Agent": "Mozilla/5.0 SurfCoreUsage/1.3"})
            with urllib.request.urlopen(req, timeout=12) as resp:
                raw = resp.read(12 * 1024 * 1024)
            from io import BytesIO
            src = Image.open(BytesIO(raw))
        else:
            if s.lower().startswith("file://"):
                p = unquote(urlparse(s).path)
                if os.name == "nt" and p.startswith("/") and len(p) > 2 and p[2] == ":":
                    p = p[1:]
            else:
                p = s
            if not os.path.exists(p):
                return None
            src = Image.open(p)
            # 大图先让解码器降采样（JPEG 走 draft，能省掉大部分解码/缩放时间）
            try:
                src.draft("RGB", size)
            except Exception:
                pass
        src = src.convert("RGB")
        sw, sh = src.size
        tw, th = size
        scale = max(tw / sw, th / sh)
        nw, nh = max(1, int(sw * scale)), max(1, int(sh * scale))
        # 放大用 BILINEAR（反正还要模糊），缩小到一半以下用 BOX（精确 2x2 均值且最快）
        if nw >= sw:
            filt = Image.BILINEAR
        elif sw >= nw * 2:
            filt = Image.BOX
        else:
            filt = Image.BILINEAR
        src = src.resize((nw, nh), filt)
        left, top = (nw - tw) // 2, (nh - th) // 2
        return src.crop((left, top, left + tw, top + th))
    except Exception:
        return None
    finally:
        if tmp:
            try:
                os.unlink(tmp)
            except Exception:
                pass


def make_gradient(size, theme):
    """无自定义背景时生成柔和渐变底图（numpy 向量化，比逐像素循环快约 100 倍）。"""
    w, h = size
    tint = THEMES[theme]["tint"]
    base = tuple(max(0, min(255, int(c * 0.55))) for c in tint)
    hi = tuple(max(0, min(255, int(c * 0.95 + 12))) for c in tint)
    try:
        import numpy as np
        t = np.linspace(0.0, 1.0, h, dtype=np.float32)[:, None]      # (h,1)
        base_a = np.array(base, dtype=np.float32)                     # (3,)
        hi_a = np.array(hi, dtype=np.float32)
        rows = base_a[None, :] * (1 - t) + hi_a[None, :] * t          # (h,3)
        arr = np.repeat(rows[:, None, :], w, axis=1)                  # (h,w,3)
        return Image.fromarray(arr.astype(np.uint8), "RGB")
    except Exception:
        pass
    # 兜底：纯色（不逐像素循环，避免卡顿）
    return Image.new("RGB", size, base)


def parse_hex_color(s, fallback):
    if not s:
        return fallback
    s = str(s).strip().lstrip("#")
    if len(s) == 6:
        try:
            return tuple(int(s[i:i + 2], 16) for i in (0, 2, 4))
        except Exception:
            return fallback
    return fallback


def fmt_uptime(sec):
    sec = int(sec or 0)
    d, rem = divmod(sec, 86400)
    h, rem = divmod(rem, 3600)
    m = rem // 60
    if d:
        return f"{d}天 {h}小时"
    if h:
        return f"{h}小时 {m}分"
    return f"{m}分钟"


def main():
    data = json.load(open(sys.argv[1], encoding="utf-8-sig"))
    out_path = sys.argv[2]

    date = data.get("date", "")
    bili = int(data.get("bili") or 0)
    qq = int(data.get("qq") or 0)
    other = int(data.get("other") or 0)
    total = int(data.get("total") or 0)
    lim = data.get("lim") or {}
    trend = data.get("trend") or []
    note = data.get("biliNote") or ""
    breakdown = data.get("breakdown") or None
    cost = data.get("cost") or {}
    cost_ok = bool(data.get("costOk"))
    cny_lim = (lim.get("cny") or {})
    device = data.get("device") or None
    style = data.get("style") or {}

    # ---- 主题 ----
    global BG, CARD, CARD2, WHITE, SUB, ACCENT, TRACK
    theme_name = style.get("theme") or "light"
    theme_name = THEME_ALIASES.get(theme_name, theme_name)
    th = THEMES.get(theme_name) or THEMES["light"]
    theme_name = theme_name if theme_name in THEMES else "light"
    tint = th["tint"]
    panel_color = th["panel"]
    BG = tuple(max(0, min(255, int(c * 0.55))) for c in tint)      # 环内圆点用
    CARD = tuple(max(0, min(255, int(c + 12))) for c in panel_color)
    CARD2 = tuple(max(0, min(255, int(c + 26))) for c in panel_color)
    WHITE = th["text"]
    SUB = th["sub"]
    ACCENT = parse_hex_color(style.get("accent"), th["accent"])
    TRACK = th["track"]
    # 用户设置的不透明度是「最低磨砂厚度」的下限；深色主题必须更厚，
    # 否则亮壁纸把面板推亮、白字发灰读不清（浅色主题没有这个限制）。
    want_alpha = style.get("opacity")
    want_alpha = float(want_alpha) if want_alpha is not None else float(th["panel_alpha"])
    floor_alpha = 0.68 if theme_name == "dark" else 0.0
    panel_alpha = max(floor_alpha, want_alpha)
    panel_alpha = max(0.0, min(1.0, panel_alpha))
    blur = int(style.get("blur") if style.get("blur") is not None else 6)
    blur = max(0, min(24, blur))

    def yuan(v):
        return f"¥{float(v or 0):.2f}"

    cost_total = float(cost.get("total") or 0)
    cost_bili = float(cost.get("bili") or 0)
    cost_qq = float(cost.get("qq") or 0)
    cost_other = float(cost.get("other") or 0)
    cny_total_lim = float(cny_lim.get("total") or 0)

    # 高度按内容动态
    bk = breakdown if isinstance(breakdown, dict) else None
    bk_key = (bk or {}).get("byKey") or []
    bk_model = (bk or {}).get("byModel") or []
    bk_tokens = sum(int(r.get("tokens") or 0) for r in bk_key) if bk else 0
    sess_n = min(len(bk_key), 6) if bk else 0
    model_n = min(len(bk_model), 6) if bk else 0
    dev_h = 172 if device else 50   # 设备信息 4 行 + 页脚 1 行；无设备时只留页脚
    # 按实际绘制到的 y 估算高度，避免内容压到设备信息/页脚
    content_bottom = 448 + (152 if trend else 0) + (28 if note else 0)
    if bk and (sess_n or model_n):
        content_bottom += (36 if not trend else 0) + 100 + sess_n * 30 + model_n * 36
    H = max(470, content_bottom) + 20 + dev_h

    # ---- 先在透明层上画内容（沿用原有坐标体系）----
    # 关键：透明层底色要用「面板色 + alpha 0」，不能用纯黑透明。
    # PIL 画抗锯齿字体时会把字形与底色混合，底色是黑就会在字边缘留下暗色毛刺。
    panel = Image.new("RGBA", (W * S, H * S), panel_color + (0,))
    d = ScaledDraw(ImageDraw.Draw(panel), S)

    f_title = font(34, True)
    f_sub = font(20, True)
    f_big = font(36, True)
    f_label = font(23, True)
    f_val = font(20, True)
    f_small = font(19, True)   # 正文：中文字重轻是小字发糊的主因，统一用半粗
    f_tiny = font(16, True)    # 趋势轴 / 页脚这类小字也用半粗，缩图后不至于消失
    f_num = font(19, True)     # 列表右侧数字

    BX0, BW = PAD - 10, W - 2 * (PAD - 10)   # 块宽：比内容略宽，留内边距

    d.text((PAD, 26), "SurfCore Usage", font=f_title, fill=WHITE)
    d.text((PAD, 60), f"日期  {date}", font=f_sub, fill=SUB)

    # ---- 顶部：总占用环形图 + 数字 ----
    cx, cy, r = PAD + 70, 170, 52
    tr = pct(total, lim.get("total"))
    ring(d, cx, cy, r, tr, color_for(tr))
    center_txt = "∞" if tr is None else f"{int(tr*100)}%"
    bb = d.textbbox((0, 0), center_txt, font=f_big)
    d.text((cx - (bb[2]-bb[0])/2, cy - (bb[3]-bb[1])/2 - 6), center_txt, font=f_big, fill=WHITE)

    d.text((PAD + 150, 118), "合计消耗", font=f_label, fill=SUB)
    d.text((PAD + 150, 144), f"{total:,} token", font=font(29, True), fill=WHITE)
    remain = max(0, int(lim.get("total") or 0) - total)
    d.text((PAD + 150, 182), f"日限额 {compact(lim.get('total'))}   剩余 {compact(remain)}", font=f_val, fill=SUB)

    if cost_ok:
        money = yuan(cost_total)
        d.text((PAD + 150, 210), money, font=font(29, True), fill=ORANGE)
        if cny_total_lim > 0:
            left = max(0.0, cny_total_lim - cost_total)
            d.text((PAD + 150 + 96, 216), f"¥限额 {cny_total_lim:.2f}  剩余 {yuan(left)}", font=f_small, fill=SUB)
        else:
            d.text((PAD + 150 + 96, 216), "¥限额不限", font=f_small, fill=SUB)

    # ---- 分类进度条 ----
    cny_of = {"B站": (cost_bili, float(cny_lim.get("bili") or 0)),
              "QQ": (cost_qq, float(cny_lim.get("qq") or 0)),
              "其他": (cost_other, float(cny_lim.get("other") or 0))}
    rows = [
        ("B站", bili, lim.get("bili"), CYAN),
        ("QQ", qq, lim.get("qq"), ACCENT),
        ("其他", other, lim.get("other"), GREEN),
    ]
    y0 = 262
    bar_x = PAD + 90
    bar_w = W - PAD * 2 - 90 - 90
    for i, (label, used, limit, color) in enumerate(rows):
        y = y0 + i * 50
        d.text((PAD, y + 2), label, font=f_label, fill=WHITE)
        ratio = pct(used, limit)
        rounded_bar(d, bar_x, y, bar_w, 18, ratio, color_for(ratio))
        right = "不限" if ratio is None else f"{ratio*100:.1f}%"
        d.text((W - PAD - 84, y + 2), right, font=f_val, fill=color_for(ratio))
        sub = f"{compact(used)} / {compact(limit)}"
        if cost_ok:
            c, cl = cny_of[label]
            sub += f"   {yuan(c)}" + (f" / 限{yuan(cl)}" if cl > 0 else "")
        d.text((bar_x, y + 24), sub, font=f_small, fill=SUB)

    y = y0 + 3 * 50 + 6
    if note:
        d.text((PAD, y), note, font=f_small, fill=ORANGE)
        y += 26

    # ---- 近 7 日趋势 ----
    if trend:
        d.text((PAD, y + 2), "近7日用量", font=f_label, fill=WHITE)
        total7 = sum(int(t.get("total") or 0) for t in trend)
        sum_txt = "合计 " + compact(total7)
        bb_sum = d.textbbox((0, 0), sum_txt, font=f_small)
        d.text((W - PAD - (bb_sum[2] - bb_sum[0]), y + 6), sum_txt, font=f_small, fill=SUB)
        if theme_name == "light":
            t_bg, t_grid, t_track = (238, 241, 248), (222, 227, 238), (206, 212, 226)
        else:
            t_bg, t_grid, t_track = (52, 55, 74), (72, 76, 100), (96, 100, 128)
        draw_trend(d, PAD, y + 34, W - PAD * 2, 78, trend, ACCENT, f_tiny, SUB,
                   trend_bg=t_bg, grid=t_grid, track=t_track, val_color=SUB)
        y = y + 34 + 64 + 48

    # ---- 各会话与模型消耗 ----
    if bk and (sess_n or model_n):
        if not trend:
            y += 34
        full_w = W - PAD * 2

        d.text((PAD, y), "各会话消耗", font=f_label, fill=WHITE)
        sum_txt2 = "合计 " + compact(bk_tokens) + " token"
        bb_s2 = d.textbbox((0, 0), sum_txt2, font=f_small)
        d.text((PAD + full_w - (bb_s2[2] - bb_s2[0]), y + 5), sum_txt2, font=f_small, fill=SUB)
        yy = y + 34
        for row in bk_key[:6]:
            toks = int(row.get("tokens") or 0)
            txt = f"{compact(toks)} token"
            bb = d.textbbox((0, 0), txt, font=f_small)
            right_w = bb[2] - bb[0]
            label = fit_text(d, str(row.get("label") or ""), f_small, full_w - right_w - 12)
            d.text((PAD, yy), label, font=f_small, fill=WHITE)
            d.text((PAD + full_w - right_w, yy), txt, font=f_num, fill=CYAN)
            yy += 30

        y = yy + 30
        d.text((PAD, y), "模型消耗", font=f_label, fill=WHITE)
        yy = y + 34
        for row in bk_model[:6]:
            toks = int(row.get("tokens") or 0)
            stats = f"{compact(toks)} token"
            bb = d.textbbox((0, 0), stats, font=f_small)
            stats_w = bb[2] - bb[0]
            avail = full_w - stats_w - 14

            name = short_model(row.get("model"))
            chosen_font = f_small
            chosen_name = None
            for fsz in (19, 18, 17, 16, 15):
                f_try = font(fsz, True)
                probe = fit_text(d, name, f_try, avail)
                bb2 = d.textbbox((0, 0), probe, font=f_try)
                if probe == name or (bb2[2] - bb2[0]) <= avail:
                    chosen_font = f_try
                    chosen_name = probe
                    if probe == name:
                        break
            if chosen_name is None:
                chosen_name = fit_text(d, name, f_small, avail)

            d.text((PAD, yy), chosen_name, font=chosen_font, fill=WHITE)
            d.text((PAD + full_w - stats_w, yy), stats, font=f_num, fill=ACCENT)
            yy += 36

    # ---- 设备信息 + 页脚（页脚紧跟在设备信息最后一行下面，不再贴画布底边）----
    f_dev = font(16, True)   # 设备信息次要行（内存/运行时间/OS）用比正文小一档的字
    if device:
        dy = H - dev_h + 12
        right = W - PAD          # 内容右边界：面板到 690，这里留 10px 内边距

        cores = int(device.get("cores") or 0)
        mem_t = int(device.get("memTotal") or 0)
        mem_u = int(device.get("memUsed") or 0)
        mem_pct = (mem_u / mem_t * 100) if mem_t else 0
        brand = brand_of(device.get("cpu"))
        icon_sz = 18
        cpu_x = PAD
        if brand:
            draw_brand_tile(d, PAD, dy + 12 + 2, icon_sz, brand)
            cpu_x = PAD + icon_sz + 7

        # 第一行：品牌图标 + CPU 名（右边界要给「N 核」让位，否则长 CPU 名会压上去）
        cores_txt = f"{cores} 核"
        cores_w = int(d.textlength(cores_txt, font=f_dev))
        cpu_avail = right - cores_w - 14 - cpu_x
        cpu = fit_text(d, str(device.get("cpu") or "Unknown CPU"), f_small, cpu_avail)
        d.text((cpu_x, dy + 12), cpu, font=f_small, fill=WHITE)
        d.text((right - cores_w, dy + 12), cores_txt, font=f_dev, fill=SUB)

        # 第二行：内存（左） + 运行时间（右对齐，字小一档，绝不越过 right）
        d.text((PAD, dy + 36), f"内存 {fmt_bytes(mem_u)} / {fmt_bytes(mem_t)}  ({mem_pct:.0f}%)", font=f_dev, fill=SUB)
        up_txt = f"运行 {fmt_uptime(device.get('uptime'))}"
        up_w = int(d.textlength(up_txt, font=f_dev))
        up_x = right - up_w
        # 极端长文本兜底：和内存行重叠时继续缩字号
        if up_x < PAD + 200:
            f_dev2 = font(14, True)
            up_w = int(d.textlength(up_txt, font=f_dev2))
            d.text((right - up_w, dy + 38), up_txt, font=f_dev2, fill=SUB)
        else:
            d.text((up_x, dy + 37), up_txt, font=f_dev, fill=SUB)

        # 第三行：OS · 架构 · Node
        d.text((PAD, dy + 62), fit_text(d, f"{device.get('os') or ''}  ·  {device.get('arch') or ''}  ·  Node {device.get('node') or ''}", f_dev, right - PAD), font=f_dev, fill=SUB)
        # 页脚：与 OS 行空开 8px
        d.text((PAD, dy + 92), "generated by SurfCore Usage", font=f_dev, fill=SUB)
    else:
        d.text((PAD, H - 40), "generated by SurfCore Usage", font=f_dev, fill=SUB)

    # ---- 合成悬浮框（整张画布也按 S 倍超采样，最后统一缩回，圆角/阴影/柱体边缘都不锯齿）----
    CWS, CHS = (W + OUT * 2) * S, (H + OUT * 2) * S
    OUTS = OUT * S

    blocks = [(BX0, 10, BW, H - 20, 30)]

    # 背景只承载「模糊后的低频信息」，直接按 1/S 分辨率载入即可，
    # 省掉两次全画布（≈320 万像素）的重采样。
    HW_, HH_ = max(1, CWS // S), max(1, CHS // S)
    bg_small, frosted_small = cached_background(
        style.get("background"), (HW_, HH_), max(0, blur), theme_name
    )

    is_light = theme_name == "light"
    canvas = bg_small.resize((CWS, CHS), Image.BILINEAR).convert("RGBA")

    alpha = int(255 * panel_alpha)
    hi_alpha = 46 if is_light else 32

    # 1)+2) 投影与高光：在 1/4 分辨率上一起画（都是低频效果），最后只放大一次
    ds = 4
    lw, lh = max(1, CWS // ds), max(1, CHS // ds)
    light_layer = Image.new("RGBA", (lw, lh), (0, 0, 0, 0))
    ld = ImageDraw.Draw(light_layer)
    for (bx, by, bw_, bh, br) in blocks:
        # 投影
        ld.rounded_rectangle(
            [(OUTS + (bx + 1) * S) / ds, (OUTS + (by + 4) * S) / ds,
             (OUTS + (bx + bw_ + 1) * S) / ds, (OUTS + (by + bh + 4) * S) / ds],
            radius=(br * S) / ds, fill=(0, 0, 0, 46),
        )
        # 高光条（贴着面板顶部）
        ld.rounded_rectangle(
            [(OUTS + (bx + 3) * S) / ds, (OUTS + (by + 3) * S) / ds,
             (OUTS + (bx + bw_ - 4) * S) / ds, (OUTS + (by + min(bh - 4, 44)) * S) / ds],
            radius=(br * S) / ds, fill=(255, 255, 255, hi_alpha),
        )
    light_layer = light_layer.filter(ImageFilter.GaussianBlur(max(1.0, 9 * S / ds)))
    canvas = Image.alpha_composite(
        canvas, light_layer.resize((CWS, CHS), Image.BILINEAR)
    )

    # 3) 逐块贴毛玻璃
    for (bx, by, bw_, bh, br) in blocks:
        x0, y0 = OUTS + bx * S, OUTS + by * S
        sw, sh = bw_ * S, bh * S
        hx, hy = x0 // S, y0 // S
        hw, hh = max(1, sw // S), max(1, sh // S)
        piece = frosted_small.crop((hx, hy, hx + hw, hy + hh)).resize((sw, sh), Image.BILINEAR).convert("RGBA")

        tint_layer = Image.new("RGBA", (sw, sh), panel_color + (alpha,))
        piece = Image.alpha_composite(piece, tint_layer)

        block_mask = Image.new("L", (sw, sh), 0)
        ImageDraw.Draw(block_mask).rounded_rectangle(
            [0, 0, sw - 1, sh - 1], radius=br * S, fill=255
        )

        canvas.paste(piece, (x0, y0), block_mask)

    # 4) 贴文字/图形层（已是 S 倍分辨率）
    canvas.alpha_composite(panel, (OUTS, OUTS))

    # 5) 缩回逻辑尺寸，得到干净的抗锯齿边缘
    if S != 1:
        canvas = canvas.resize((W + OUT * 2, H + OUT * 2),
                               Image.BOX if S == int(S) else Image.LANCZOS)

    canvas.convert("RGB").save(out_path, "PNG", compress_level=1)
    print("SAVED " + out_path)


if __name__ == "__main__":
    main()
