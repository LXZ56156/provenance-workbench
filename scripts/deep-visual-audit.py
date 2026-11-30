import cv2
import numpy as np
from pathlib import Path

frames = [
  'runs/visual-auto-20261026/extra-frames/frames/TW-0007/TW-0007-4s.png',
  'runs/twitter-workbench-frames-current/workers/auto/frames/TW-0007/TW-0007-9.150000s-e080b1a4406c.png',
  'runs/visual-auto-20261026/extra-frames/frames/TW-0007/TW-0007-12s.png',
  'runs/visual-auto-20261026/extra-frames/frames/TW-0007/TW-0007-20s.png',
  'runs/visual-auto-20261026/extra-frames/frames/TW-0007/TW-0007-28s.png',
  'runs/twitter-workbench-frames-current/workers/auto/frames/TW-0007/TW-0007-30.500000s-88b43655ffa5.png',
  'runs/visual-auto-20261026/extra-frames/frames/TW-0007/TW-0007-36s.png',
  'runs/visual-auto-20261026/extra-frames/frames/TW-0007/TW-0007-44s.png',
  'runs/twitter-workbench-frames-current/workers/auto/frames/TW-0007/TW-0007-51.850000s-92f0bd778cee.png',
  'runs/visual-auto-20261026/extra-frames/frames/TW-0007/TW-0007-52s.png',
  'runs/visual-auto-20261026/extra-frames/frames/TW-0007/TW-0007-59s.png'
]

print("=== DEEP VISUAL AUDIT FOR TW-0007 FRAMES ===")

# 分析两两之间的全图相关性
imgs = [cv2.imread(f) for f in frames]
hsvs = [cv2.cvtColor(img, cv2.COLOR_BGR2HSV) for img in imgs]

# 计算各帧的主色调和饱和度/亮度
for idx, (f, img, hsv) in enumerate(zip(frames, imgs, hsvs)):
    h, w, _ = img.shape
    # 平均亮度、对比度
    gray = cv2.cvtColor(img, cv2.COLOR_BGR2GRAY)
    mean_val, std_val = cv2.meanStdDev(gray)
    
    # 皮肤颜色比例 (YCrCb)
    ycrcb = cv2.cvtColor(img, cv2.COLOR_BGR2YCrCb)
    skin_mask = cv2.inRange(ycrcb, np.array([0, 133, 77]), np.array([255, 173, 127]))
    skin_ratio = np.sum(skin_mask > 0) / (h * w)
    
    # 主色调直方图
    hist_h = cv2.calcHist([hsv], [0], None, [16], [0, 180])
    dom_hue = int(np.argmax(hist_h) * (180 / 16))
    
    print(f"Frame #{idx:2d} ({Path(f).name[:25]}): brightness={mean_val[0][0]:.1f}, contrast={std_val[0][0]:.1f}, skin_pct={skin_ratio*100:.1f}%, dom_hue={dom_hue}")

print("\n=== FRAME-TO-FRAME SIMILARITY MATRIX (Hist correlation) ===")
for i in range(len(imgs)):
    row = []
    hist_i = cv2.calcHist([hsvs[i]], [0, 1], None, [16, 16], [0, 180, 0, 256])
    cv2.normalize(hist_i, hist_i, 0, 1, cv2.NORM_MINMAX)
    for j in range(len(imgs)):
        hist_j = cv2.calcHist([hsvs[j]], [0, 1], None, [16, 16], [0, 180, 0, 256])
        cv2.normalize(hist_j, hist_j, 0, 1, cv2.NORM_MINMAX)
        sim = cv2.compareHist(hist_i, hist_j, cv2.HISTCMP_CORREL)
        row.append(f"{sim:.2f}")
    print(f"F{i:2d}: " + " ".join(row))
