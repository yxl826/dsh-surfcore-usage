# -*- coding: utf-8 -*-
"""
SurfCore Usage 状态卡片渲染器（status-pro 风格）
用法: python render_usage.py <json数据文件> <输出png路径>

输入 JSON 由 surf-usage.js 生成：
{
  "date": "2026-11-29",
  "bili": 51717875, "qq": 93590118, "other": 4392280, "total": 149700273,
  "lim": {"bili":50000000,"qq":150000000,"other":20000000,"total":200000000},
  "trend": [{"day":"11-23","total":...}, ...],
  "biliNote": ""
}
"""
import json
import sys
from PIL import Image, ImageDraw, ImageFont, ImageFilter

W = 720
PAD = 40

# 配色（深色毛玻璃风）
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

import os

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


def font(size, bold=False):
    for p in ([_FONT_BOLD, _FONT_NORMAL] if bold else [_FONT_NORMAL]):
        try:
            return ImageFont.truetype(p, size)
        except Exception:
            continue
    return ImageFont.load_default()


def compact(n):
    n = int(n or 0)
    if n >= 1e8:
        return f"{n/1e8:.2f}亿"
    if n >= 1e4:
        return f"{n/1e4:.1f}万"
    return f"{n:,}"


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
    r2 = min(max(ratio, 0), 1)
    end = 360 * r2
    draw.arc(box, start=-90, end=-90 + end, fill=color, width=width)


def draw_trend(draw, x, y, w, h, points, color, label_font, sub_color):
    """
    趋势折线：横轴按「每天一格」均匀排布。
    每天一个数据点、一条刻度线、一个 MM-DD 标签（居中，贴边自动修正）。
    """
    vals = [max(0, int(p.get("total") or 0)) for p in points]
    labels = [str(p.get("day") or "")[-5:] for p in points]
    n = len(vals)
    if n == 0:
        return

    mx = max(vals) or 1
    step = (w / (n - 1)) if n > 1 else 0.0
    px_list = [x + step * i for i in range(n)]
    py_list = [y + h - (h * v / mx) for v in vals]

    # 基线 + 每日刻度
    draw.line([(x, y + h), (x + w, y + h)], fill=TRACK, width=2)
    for i in range(n):
        draw.line([(px_list[i], y + h), (px_list[i], y + h + 4)], fill=TRACK, width=2)

    # 面积填充
    if n >= 2:
        poly = list(zip(px_list, py_list)) + [(x + w, y + h), (x, y + h)]
        draw.polygon(poly, fill=CARD2)

    # 折线
    for i in range(n - 1):
        draw.line([(px_list[i], py_list[i]), (px_list[i + 1], py_list[i + 1])], fill=color, width=3)

    # 数据点 + 日期标签（每天一个）
    for i in range(n):
        px, py = px_list[i], py_list[i]
        draw.ellipse([px - 4, py - 4, px + 4, py + 4], fill=color)
        draw.ellipse([px - 1.6, py - 1.6, px + 1.6, py + 1.6], fill=BG)
        txt = labels[i]
        bbox = draw.textbbox((0, 0), txt, font=label_font)
        tw = bbox[2] - bbox[0]
        tx = px - tw / 2
        tx = max(2, min(w + 2 * x - tw - 2, tx))   # 不让首尾标签出界
        draw.text((tx, y + h + 9), txt, font=label_font, fill=sub_color)


def short_model(name):
    """把模型名压短：去掉厂商前缀和 :free/:latest 这类后缀，保留可辨识部分。"""
    s = str(name or "")
    for suffix in (":free", ":latest", "-free", "-latest"):
        if s.endswith(suffix):
            s = s[: -len(suffix)]
    if "/" in s:
        vendor, rest = s.split("/", 1)
        short_vendor = {
            "nvidia": "NV",
            "modelscope": "MS",
            "deepseek-ai": "DS",
            "anthropic": "ANT",
            "openai": "OAI",
            "google": "G",
            "qwen": "QW",
            "meta-llama": "LL",
        }.get(vendor, vendor)
        return f"{short_vendor}/{rest}"
    return s


def fit_text(draw, text, fnt, max_w):
    """按像素宽度自适应：放不下就中间省略，保证不越过列边界。"""
    s = str(text or "")
    if not s:
        return ""
    try:
        bb = draw.textbbox((0, 0), s, font=fnt)
        if bb[2] - bb[0] <= max_w:
            return s
    except Exception:
        return s[:12]
    # 逐步缩短，保留头尾
    for cut in range(len(s) - 1, 2, -1):
        head = max(1, int(cut * 0.62))
        tail = max(1, cut - head)
        cand = s[:head] + "…" + (s[-tail:] if tail else "")
        bb = draw.textbbox((0, 0), cand, font=fnt)
        if bb[2] - bb[0] <= max_w:
            return cand
    return s[:6] + "…"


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

    def yuan(v):
        return f"¥{float(v or 0):.2f}"

    cost_total = float(cost.get("total") or 0)
    cost_bili = float(cost.get("bili") or 0)
    cost_qq = float(cost.get("qq") or 0)
    cost_other = float(cost.get("other") or 0)
    cny_total_lim = float(cny_lim.get("total") or 0)

    # 高度按内容动态（趋势图含每日标签，比原来高）
    bk = breakdown if isinstance(breakdown, dict) else None
    bk_key = (bk or {}).get("byKey") or []
    bk_model = (bk or {}).get("byModel") or []
    # 只统计 token：调用次数不再展示（用户要求图里不出现「N 次」）。
    bk_tokens = sum(int(r.get("tokens") or 0) for r in bk_key) if bk else 0
    sess_n = min(len(bk_key), 6) if bk else 0
    model_n = min(len(bk_model), 6) if bk else 0
    # 会话单行 26px、模型单行 30px（名字太长自动缩字号，保持右侧数字同一行对齐）
    bk_h = (40 + sess_n * 26 + 26 + 40 + model_n * 30) if (bk and (sess_n or model_n)) else 0
    H = 470 + (150 if trend else 0) + (28 if note else 0) + bk_h
    img = Image.new("RGB", (W, H), BG)
    d = ImageDraw.Draw(img)

    f_title = font(30, True)
    f_sub = font(18)
    f_big = font(34, True)
    f_label = font(20, True)
    f_val = font(18)
    f_small = font(15)

    d.text((PAD, 28), "SurfCore Usage", font=f_title, fill=WHITE)
    d.text((PAD, 66), f"日期  {date}", font=f_sub, fill=SUB)

    # ---- 顶部：总占用环形图 + 数字 ----
    cx, cy, r = PAD + 70, 170, 52
    tr = pct(total, lim.get("total"))
    ring(d, cx, cy, r, tr, color_for(tr))
    center_txt = "∞" if tr is None else f"{int(tr*100)}%"
    bb = d.textbbox((0, 0), center_txt, font=f_big)
    d.text((cx - (bb[2]-bb[0])/2, cy - (bb[3]-bb[1])/2 - 6), center_txt, font=f_big, fill=WHITE)

    d.text((PAD + 150, 118), "合计消耗", font=f_label, fill=SUB)
    d.text((PAD + 150, 144), f"{total:,} token", font=font(26, True), fill=WHITE)
    remain = max(0, int(lim.get("total") or 0) - total)
    d.text((PAD + 150, 182), f"日限额 {compact(lim.get('total'))}   剩余 {compact(remain)}", font=f_val, fill=SUB)

    # 人民币花费（醒目）
    if cost_ok:
        money = yuan(cost_total)
        d.text((PAD + 150, 208), money, font=font(26, True), fill=ORANGE)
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

    # ---- 近 7 日趋势（横轴按天均匀排布）----
    if trend:
        d.text((PAD, y + 2), "近7日用量", font=f_label, fill=WHITE)
        total7 = sum(int(t.get("total") or 0) for t in trend)
        sum_txt = "合计 " + compact(total7)
        bb_sum = d.textbbox((0, 0), sum_txt, font=f_small)
        d.text((W - PAD - (bb_sum[2] - bb_sum[0]), y + 6), sum_txt, font=f_small, fill=SUB)
        draw_trend(d, PAD, y + 34, W - PAD * 2, 64, trend, ACCENT, font(12), SUB)
        # 把 y 推进到趋势图（含日期标签）下方，避免后续区块压上去
        y = y + 34 + 64 + 48

    # ---- 各会话（单行）与 模型消耗（双行全宽）----
    if bk and (sess_n or model_n):
        if not trend:
            y += 34
        full_w = W - PAD * 2

        # 各会话：标签在左，token 右对齐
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
            d.text((PAD + full_w - right_w, yy), txt, font=f_small, fill=CYAN)
            yy += 26

        # 模型消耗：名字与 token 同一行，名字过长自动缩小字号
        y = yy + 26
        d.text((PAD, y), "模型消耗", font=f_label, fill=WHITE)
        yy = y + 34
        for row in bk_model[:6]:
            toks = int(row.get("tokens") or 0)
            stats = f"{compact(toks)} token"
            bb = d.textbbox((0, 0), stats, font=f_small)
            stats_w = bb[2] - bb[0]
            avail = full_w - stats_w - 14

            name = short_model(row.get("model"))
            # 从大到小试字号，选第一个能放下的，保证右侧数字始终同一行
            chosen_font = f_small
            chosen_name = None
            for fsz in (15, 14, 13, 12, 11):
                f_try = font(fsz)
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
            d.text((PAD + full_w - stats_w, yy), stats, font=f_small, fill=ACCENT)
            yy += 30

    d.text((PAD, H - 30), "generated by SurfCore Usage", font=f_small, fill=(90, 98, 120))

    img.save(out_path, "PNG")
    print("SAVED " + out_path)


if __name__ == "__main__":
    main()
