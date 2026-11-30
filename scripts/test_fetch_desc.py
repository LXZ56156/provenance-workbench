import urllib.request
import re
import html

urls = [
    "https://tour.trueanal.com/scenes/maddie-wants-an-ass-full",
    "https://tour.nympho.com/scenes/jewel-does-it-well",
    "https://tour.analonly.com/scenes/anal-fantasy-team-with-anny-and-avi-allanal"
]

for url in urls:
    req = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64)"})
    try:
        with urllib.request.urlopen(req, timeout=10) as resp:
            text = resp.read().decode("utf-8", errors="ignore")
            # 找 og:description 或 meta description
            og = re.findall(r'<meta\s+property=["\']og:description["\']\s+content=["\'](.*?)["\']', text, re.I)
            if not og:
                og = re.findall(r'<meta\s+name=["\']description["\']\s+content=["\'](.*?)["\']', text, re.I)
            
            # 同时看看页面里有没有发布日期
            dates = re.findall(r'class=["\'][^"\']*date[^"\']*["\'][^>]*>(.*?)<', text, re.I)
            
            clean_desc = html.unescape(og[0]) if og else "None"
            print(f"URL: {url}")
            print(f"  Desc: {clean_desc[:120]}...")
            print(f"  Dates: {dates[:3]}")
    except Exception as e:
        print(f"URL: {url} Error: {e}")
