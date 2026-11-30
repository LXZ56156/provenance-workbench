import sys
from pathlib import Path
ROOT = Path('.').resolve()
sys.path.insert(0, str(ROOT / 'scripts'))
sys.path.insert(0, str(ROOT / 'scripts/lib'))

from lib.visual_compare import compare as compare_visual

frames = [
    'runs/visual-auto-20261026/extra-frames/frames/TW-0007/TW-0007-4s.png',
    'runs/twitter-workbench-frames-current/workers/auto/frames/TW-0007/TW-0007-9.150000s-e080b1a4406c.png',
    'runs/visual-auto-20261026/extra-frames/frames/TW-0007/TW-0007-12s.png',
    'runs/visual-auto-20261026/extra-frames/frames/TW-0007/TW-0007-20s.png'
]

previews = [
    'data/previews/analonly/2e/2e2cb13f5e2c2e0e2a10bf0c7e5d02020cbc0e6545113184248fd6c7846df496.jpg',
    'data/previews/analonly/77/776a2129fc76b41e88f6753bdbc0539d8775842590f262f6cef57d381a8d843e.jpg',
    'data/previews/analonly/10/103dfbebef9c2f99ce2db3bd8e66c09e6c75c0f1e5072db7a2e20f3edf1e6a9f.jpg'
]

for f in frames:
    print(f"\nTarget Frame: {Path(f).name}")
    for p in previews:
        res = compare_visual([f], [p])
        sig = res.get('signals', {})
        print(f"  vs {Path(p).name[:10]}: sift_good={sig.get('sift_good')} inliers={sig.get('sift_inliers')} edge={sig.get('edge'):.3f} color={sig.get('color'):.3f} score={res.get('score')}")
