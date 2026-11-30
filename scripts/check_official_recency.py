import urllib.request
import re

sites = {
    "trueanal": "https://tour.trueanal.com/scenes",
    "allanal": "https://tour.allanal.com/scenes",
    "analonly": "https://tour.analonly.com/scenes",
    "nympho": "https://tour.nympho.com/scenes",
    "swallowed": "https://tour.swallowed.com/scenes",
}

print("=== 检查官方网站最新场景与分页 ===")
for name, url in sites.items():
    req = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64)"})
    try:
        with urllib.request.urlopen(req, timeout=10) as resp:
            html = resp.read().decode("utf-8", errors="ignore")
            # 找第一部场景的标题和链接
            scenes = re.findall(r'href=["\'](/scenes/[^"\']+)["\'][^>]*>(.*?)</a>', html, re.I)
            clean_scenes = []
            for href, title in scenes:
                t = re.sub(r'<[^>]+>', '', title).strip()
                if t and len(t) > 3 and not re.search(r'view|more|page', t, re.I):
                    clean_scenes.append((href, t))
            
            # 找最大页码
            pages = re.findall(r'page=(\d+)', html)
            max_p = max([int(p) for p in pages]) if pages else 1

            # 找日期
            dates = re.findall(r'(\d+(?:st|nd|rd|th)\s+[A-Za-z]+\s+\d{4})', html)
            
            print(f"[{name:10s}] 最大页码: {max_p:3d} | 最新场景样本: {clean_scenes[0] if clean_scenes else 'None'} | 最新日期: {dates[0] if dates else 'None'}")
    except Exception as e:
        print(f"[{name:10s}] Error: {e}")
