"""Local-only visual features shared by the index, query and evaluation CLIs.

No network, no model download and no writes happen here. DINOv2 is optional:
the ONNX model is loaded only when the caller supplies a model path.
"""
import math
from pathlib import Path

import cv2
import numpy as np
from PIL import Image

try:
    from .memory_guard import bounded_dict_put
except ImportError:
    from memory_guard import bounded_dict_put  # type: ignore

N = 32
DCT = np.zeros((N, N), dtype=np.float64)
for _i in range(N):
    _scale = math.sqrt(1 / N) if _i == 0 else math.sqrt(2 / N)
    for _j in range(N):
        DCT[_i, _j] = _scale * math.cos(math.pi * (2 * _j + 1) * _i / (2 * N))

SIFT = cv2.SIFT_create(nfeatures=2000, contrastThreshold=0.02, edgeThreshold=10)
GLOBAL_CACHE = {}
SIFT_CACHE = {}
DINO_CACHE = {}
DINO_SESSION = None


def load_image(path, size=(256, 256)):
    image = Image.open(path).convert("RGB")
    image.thumbnail(size, Image.Resampling.LANCZOS)
    return image


def phash(path):
    image = load_image(path).convert("L").resize((32, 32), Image.Resampling.LANCZOS)
    pixels = np.asarray(image, dtype=np.float64)
    dct = DCT @ pixels @ DCT.T
    low = dct[:8, :8]
    return (low > np.median(low[1:])).astype(np.uint8).flatten()


def dhash(path):
    image = load_image(path).convert("L").resize((9, 8), Image.Resampling.LANCZOS)
    pixels = np.asarray(image, dtype=np.int16)
    return (pixels[:, 1:] > pixels[:, :-1]).astype(np.uint8).flatten()


def color_grid(path, grid=4):
    image = load_image(path).resize((grid * 16, grid * 16), Image.Resampling.LANCZOS)
    pixels = np.asarray(image, dtype=np.float64) / 255.0
    vector = []
    for row in np.array_split(pixels, grid, axis=0):
        for cell in np.array_split(row, grid, axis=1):
            vector.extend(cell.reshape(-1, 3).mean(axis=0))
    vector = np.asarray(vector, dtype=np.float64)
    vector -= vector.mean()
    norm = np.linalg.norm(vector)
    return (vector / norm if norm else vector).astype(np.float32)


def edge_hist(path, grid=4, bins=8):
    image = load_image(path).convert("L").resize((128, 128), Image.Resampling.LANCZOS)
    pixels = np.asarray(image, dtype=np.float64) / 255.0
    gx = np.zeros_like(pixels)
    gy = np.zeros_like(pixels)
    gx[:, 1:-1] = pixels[:, 2:] - pixels[:, :-2]
    gy[1:-1, :] = pixels[2:, :] - pixels[:-2, :]
    magnitude = np.hypot(gx, gy)
    angle = np.minimum(((np.arctan2(gy, gx) + math.pi) / (2 * math.pi) * bins).astype(int), bins - 1)
    vector = []
    for rows in np.array_split(np.arange(pixels.shape[0]), grid):
        for cols in np.array_split(np.arange(pixels.shape[1]), grid):
            hist = np.bincount(angle[np.ix_(rows, cols)].ravel(), weights=magnitude[np.ix_(rows, cols)].ravel(), minlength=bins)
            vector.extend(hist)
    vector = np.asarray(vector, dtype=np.float64)
    norm = np.linalg.norm(vector)
    return (vector / norm if norm else vector).astype(np.float32)


def global_features(path):
    key = str(Path(path).resolve())
    if key not in GLOBAL_CACHE:
        bounded_dict_put(GLOBAL_CACHE, key, {"phash": phash(key), "dhash": dhash(key), "color": color_grid(key), "edge": edge_hist(key)}, max_entries=600)
    return GLOBAL_CACHE[key]


def _resized_gray(path, max_size=900):
    image = cv2.imread(str(path), cv2.IMREAD_GRAYSCALE)
    if image is None:
        return None
    height, width = image.shape
    scale = max_size / max(height, width)
    if scale < 1:
        image = cv2.resize(image, (int(width * scale), int(height * scale)), interpolation=cv2.INTER_AREA)
    return image


def sift_features(path):
    key = str(Path(path).resolve())
    if key in SIFT_CACHE:
        return SIFT_CACHE[key]
    image = _resized_gray(key)
    if image is None:
        return bounded_dict_put(SIFT_CACHE, key, None, max_entries=256)
    h, w = image.shape
    mask = np.ones((h, w), dtype=np.uint8) * 255
    # 遮蔽右下角静态台标高发区 (高 > 0.80, 宽 > 0.70)，杜绝同厂牌白字水印伪内点
    mask[int(h * 0.80):, int(w * 0.70):] = 0
    keypoints, desc = SIFT.detectAndCompute(image, mask)
    val = None if desc is None else {"desc": desc, "points": np.float32([kp.pt for kp in keypoints])}
    return bounded_dict_put(SIFT_CACHE, key, val, max_entries=256)


def homography_valid(homography, inliers):
    """Reject collapsed or reflected homographies that inflate inlier counts."""
    if homography is None or inliers < 4:
        return False
    det = float(np.linalg.det(homography))
    singular = np.linalg.svd(homography, compute_uv=False)
    cond = float(singular[0] / max(singular[-1], 1e-12))
    return bool(0.02 <= det <= 50.0 and cond < 1e6)


def sift_match(query, candidate, matcher=None):
    empty = {"good": 0, "inliers": 0, "det": None, "cond": None, "valid": False}
    if query is None or candidate is None or len(query["desc"]) < 2 or len(candidate["desc"]) < 2:
        return empty
    matcher = matcher or cv2.BFMatcher(cv2.NORM_L2)
    pairs = matcher.knnMatch(query["desc"], candidate["desc"], k=2)
    good = [first for first, second in pairs if first.distance < 0.75 * second.distance]
    inliers = 0
    det = None
    cond = None
    if len(good) >= 4:
        src = np.float32([query["points"][m.queryIdx] for m in good]).reshape(-1, 1, 2)
        dst = np.float32([candidate["points"][m.trainIdx] for m in good]).reshape(-1, 1, 2)
        homography, mask = cv2.findHomography(src, dst, cv2.RANSAC, 5.0)
        if mask is not None:
            inliers = int(mask.sum())
        if homography is not None:
            det = float(np.linalg.det(homography))
            singular = np.linalg.svd(homography, compute_uv=False)
            cond = float(singular[0] / max(singular[-1], 1e-12))
    # A collapsed or reflected homography can make unrelated images look like
    # they have dozens of inliers. Reject it before any caller counts a match.
    valid = bool(homography_valid(homography, inliers)) if len(good) >= 4 else False
    return {"good": len(good), "inliers": inliers, "det": det, "cond": cond, "valid": valid}


def init_dino(model_path):
    global DINO_SESSION
    if DINO_SESSION is None:
        try:
            from .onnx_runtime import create_ort_session
        except ImportError:
            from onnx_runtime import create_ort_session  # type: ignore
        DINO_SESSION = create_ort_session(model_path)
    return DINO_SESSION


def dino_embedding_image(image, model_path=None):
    """DINOv2 embedding for a PIL image or a BGR OpenCV array."""
    if not model_path:
        return None
    if isinstance(image, np.ndarray):
        image = Image.fromarray(cv2.cvtColor(image, cv2.COLOR_BGR2RGB))
    else:
        image = image.convert("RGB")
    session = init_dino(model_path)
    width, height = image.size
    scale = 256 / min(width, height)
    image = image.resize((round(width * scale), round(height * scale)), Image.Resampling.BICUBIC)
    left = (image.width - 224) // 2
    top = (image.height - 224) // 2
    image = image.crop((left, top, left + 224, top + 224))
    array = np.asarray(image, dtype=np.float32) / 255.0
    mean = np.array([0.485, 0.456, 0.406], dtype=np.float32)
    std = np.array([0.229, 0.224, 0.225], dtype=np.float32)
    array = ((array - mean) / std).transpose(2, 0, 1)[None, ...]
    output = session.run(["pooler_output"], {session.get_inputs()[0].name: array})[0][0]
    vector = output / (np.linalg.norm(output) or 1.0)
    return vector.astype(np.float32)


def dino_patch_embeddings(image, model_path=None, grid=2):
    """Patch-level DINO embeddings for localized clothing/tattoo evidence."""
    if not model_path:
        return []
    if isinstance(image, np.ndarray):
        image = Image.fromarray(cv2.cvtColor(image, cv2.COLOR_BGR2RGB))
    else:
        image = image.convert("RGB")
    width, height = image.size
    patch_width, patch_height = width // grid, height // grid
    vectors = []
    for row in range(grid):
        for column in range(grid):
            left = column * patch_width
            top = row * patch_height
            crop = image.crop((left, top, left + patch_width, top + patch_height))
            vector = dino_embedding_image(crop, model_path)
            if vector is not None:
                vectors.append(vector)
    return vectors


def dino_patch_similarity(left_image, right_image, model_path=None, grid=2):
    left = dino_patch_embeddings(left_image, model_path, grid)
    right = dino_patch_embeddings(right_image, model_path, grid)
    if not left or not right:
        return None
    scores = [float(np.dot(a, b)) for a in left for b in right]
    return {"best": max(scores), "mean": sum(scores) / len(scores),
            "patches_left": len(left), "patches_right": len(right)}


def dino_embedding(path, model_path=None):
    key = str(Path(path).resolve())
    if key in DINO_CACHE:
        return DINO_CACHE[key]
    if not model_path:
        return None
    vector = dino_embedding_image(Image.open(key), model_path)
    return bounded_dict_put(DINO_CACHE, key, vector, max_entries=500)


OUTFIT_CACHE = {}


def outfit_color_signature(path, bins=36):
    """Colour histogram of clothing pixels near skin.

    Close-up adult frames are mostly skin, so a whole-image colour histogram is
    dominated by the background. Anchor on skin, dilate it, and keep saturated
    or dark non-skin pixels in that neighbourhood: this captures bikinis,
    fishnets and gloves while ignoring most of the set.
    """
    key = str(Path(path).resolve())
    if key in OUTFIT_CACHE:
        return OUTFIT_CACHE[key]
    image = cv2.imread(key)
    if image is None:
        return bounded_dict_put(OUTFIT_CACHE, key, None, max_entries=800)
    height, width = image.shape[:2]
    if width > 480:
        image = cv2.resize(image, (480, round(480 * height / width)), interpolation=cv2.INTER_AREA)
    hsv = cv2.cvtColor(image, cv2.COLOR_BGR2HSV)
    hue, saturation, value = cv2.split(hsv)
    skin = (((hue < 25) | (hue > 160)) & (saturation > 30)
            & (saturation < 180) & (value > 50)).astype(np.uint8)
    kernel_size = max(15, (min(image.shape[:2]) // 5) | 1)
    kernel = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (kernel_size, kernel_size))
    near_skin = cv2.dilate(skin, kernel) > 0
    clothing = near_skin & (skin == 0) & ((saturation >= 70) | (value < 60))
    histogram = np.bincount(hue[clothing], weights=saturation[clothing].astype(np.float64),
                            minlength=180).astype(np.float64)
    histogram = histogram.reshape(bins, 180 // bins).sum(axis=1)
    total = histogram.sum()
    if total:
        histogram /= total
    return bounded_dict_put(OUTFIT_CACHE, key, histogram.astype(np.float32), max_entries=800)


def outfit_similarity(left, right):
    if left is None or right is None:
        return None
    return float(np.minimum(left, right).sum())


def global_similarity(left, right):
    return {
        "phash": float(1 - np.count_nonzero(left["phash"] != right["phash"]) / 64),
        "dhash": float(1 - np.count_nonzero(left["dhash"] != right["dhash"]) / 64),
        "color": max(0.0, float(np.dot(left["color"], right["color"]))),
        "edge": max(0.0, float(np.dot(left["edge"], right["edge"]))),
    }
