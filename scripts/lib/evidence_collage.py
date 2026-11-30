"""取证级视觉拼版（Evidence Collage）与局部人脸特写抽取模块。

为多模态大模型（VLM）提供高信息密度对比输入：
1. 上部网格：多时点原帧 / 官方剧照全图（保留服饰、动作、构图与场景背景）；
2. 下部条带：基于 InsightFace 自动检出并适当外扩（保留发型、耳饰与妆容）的高清人脸特写；
3. 计算输入文件指纹（路径 + 大小 + mtime_ns），支撑 VLM 裁决缓存的精确失效与命中。
"""
from __future__ import annotations

import base64
import hashlib
import io
import os
import threading
from pathlib import Path
from typing import Any

import cv2
from PIL import Image, ImageDraw

try:
    from .memory_guard import bounded_dict_put
    from .onnx_runtime import is_plausible_face_detection
except ImportError:
    from memory_guard import bounded_dict_put  # type: ignore
    from onnx_runtime import is_plausible_face_detection  # type: ignore

ROOT = Path(__file__).resolve().parents[2]
_FACE_LOCK = threading.Lock()
_FACE_CROP_CACHE: dict[str, list[tuple[float, bytes]]] = {}


def load_env_file(env_path: Path | None = None) -> None:
    """加载项目根目录 .env 到环境变量（不覆盖进程已有变量，且不依赖第三方包）。"""
    path = env_path or (ROOT / ".env")
    if not path.exists():
        return
    try:
        for raw_line in path.read_text(encoding="utf-8").splitlines():
            line = raw_line.strip()
            if not line or line.startswith("#") or "=" not in line:
                continue
            key, val = line.split("=", 1)
            key = key.strip()
            val = val.strip().strip('"').strip("'")
            if key and key not in os.environ:
                os.environ[key] = val
    except OSError:
        pass


def resolve_path(path: str | Path) -> Path:
    p = Path(path)
    return p if p.is_absolute() else (ROOT / p)


def compute_files_digest(paths: list[str | Path]) -> str:
    """基于文件相对路径、字节数与修改时间戳生成稳定摘要。"""
    h = hashlib.sha256()
    for raw in paths:
        p = resolve_path(raw)
        try:
            rel = str(p.resolve().relative_to(ROOT)).replace("\\", "/")
        except ValueError:
            rel = str(p).replace("\\", "/")
        h.update(rel.encode("utf-8"))
        try:
            st = p.stat()
            h.update(f":{st.st_size}:{st.st_mtime_ns};".encode("ascii"))
        except OSError:
            h.update(b":missing;")
    return h.hexdigest()[:24]


def _get_face_crops_for_file(path: Path) -> list[tuple[float, bytes]]:
    """提取单张图片中的高清人脸裁剪（外扩 45% 以保留发型、耳环与妆容）。"""
    key = str(path.resolve())
    with _FACE_LOCK:
        if key in _FACE_CROP_CACHE:
            return _FACE_CROP_CACHE[key]

    try:
        from .visual_identity import _face_app
    except ImportError:
        from visual_identity import _face_app  # type: ignore

    crops: list[tuple[float, bytes]] = []
    img_bgr = cv2.imread(key)
    if img_bgr is not None:
        with _FACE_LOCK:
            app = _face_app()
            faces = []
            if app is not None:
                try:
                    faces = app.get(img_bgr)
                except Exception:
                    faces = []
        h, w = img_bgr.shape[:2]
        area_total = float(max(1, h * w))
        for face in faces:
            if not is_plausible_face_detection(face, min_score=0.50, min_size=22.0):
                continue
            det_score = float(getattr(face, "det_score", 0.0))
            x1, y1, x2, y2 = [float(v) for v in face.bbox]
            bw, bh = x2 - x1, y2 - y1
            area_ratio = (bw * bh) / area_total
            # 外扩 45% 保留五官周边发型、发饰、耳饰与颈部细节
            pad_x = bw * 0.45
            pad_y = bh * 0.45
            cx1 = max(0, int(round(x1 - pad_x)))
            cy1 = max(0, int(round(y1 - pad_y * 1.1)))
            cx2 = min(w, int(round(x2 + pad_x)))
            cy2 = min(h, int(round(y2 + pad_y * 0.9)))
            if cx2 - cx1 < 16 or cy2 - cy1 < 16:
                continue
            crop_rgb = cv2.cvtColor(img_bgr[cy1:cy2, cx1:cx2], cv2.COLOR_BGR2RGB)
            pil_crop = Image.fromarray(crop_rgb)
            buf = io.BytesIO()
            pil_crop.save(buf, format="PNG")
            # 排序分：检测置信度 * 面积权重，优先挑选最清晰的主角正脸
            rank_score = det_score * min(0.15, max(0.005, area_ratio))
            crops.append((rank_score, buf.getvalue()))
        crops.sort(key=lambda item: item[0], reverse=True)

    with _FACE_LOCK:
        bounded_dict_put(_FACE_CROP_CACHE, key, crops[:2], max_entries=128)
    return crops[:2]


def build_evidence_collage(
    image_paths: list[str | Path],
    title_prefix: str,
    *,
    max_frames: int = 4,
    include_face_crops: bool = True,
    max_face_crops: int = 3,
    cell_w: int = 448,
    cell_h: int = 300,
    face_cell_size: int = 210,
    jpeg_quality: int = 86,
) -> tuple[str | None, dict[str, Any]]:
    """拼接【全景多帧网格 + 局部高清人脸特写条带】，返回 base64 data URL 与元信息。"""
    valid: list[Path] = []
    for raw in image_paths:
        p = resolve_path(raw)
        if p.exists() and p.is_file():
            valid.append(p)
        if len(valid) >= max_frames:
            break
    if not valid:
        return None, {"frames_used": [], "face_crops": 0, "has_detected_face": False, "digest": ""}

    cols = 2 if len(valid) > 1 else 1
    rows = (len(valid) + cols - 1) // cols

    all_face_crops: list[tuple[float, int, bytes]] = []
    if include_face_crops:
        for f_idx, p in enumerate(valid, 1):
            for score, png_bytes in _get_face_crops_for_file(p):
                all_face_crops.append((score, f_idx, png_bytes))
        all_face_crops.sort(key=lambda item: item[0], reverse=True)
        all_face_crops = all_face_crops[:max_face_crops]

    strip_h = (face_cell_size + 26) if all_face_crops else 0
    canvas_w = max(cols * cell_w, len(all_face_crops) * face_cell_size if all_face_crops else 0)
    canvas_h = rows * cell_h + strip_h
    canvas = Image.new("RGB", (canvas_w, canvas_h), (18, 18, 18))
    draw = ImageDraw.Draw(canvas)

    used_rels: list[str] = []
    for idx, p in enumerate(valid):
        try:
            with Image.open(p) as im:
                img = im.convert("RGB")
            img.thumbnail((cell_w - 8, cell_h - 26), Image.Resampling.LANCZOS)
            r, c = divmod(idx, cols)
            x0, y0 = c * cell_w, r * cell_h
            canvas.paste(img, (x0 + (cell_w - img.width) // 2, y0 + 24))
            draw.rectangle([x0 + 4, y0 + 2, x0 + 185, y0 + 22], fill=(0, 0, 0))
            draw.text((x0 + 8, y0 + 5), f"{title_prefix} #{idx + 1}", fill=(255, 220, 80))
            try:
                used_rels.append(str(p.resolve().relative_to(ROOT)).replace("\\", "/"))
            except ValueError:
                used_rels.append(str(p).replace("\\", "/"))
        except Exception:
            continue

    if all_face_crops:
        y_strip = rows * cell_h
        slot_w = canvas_w // len(all_face_crops)
        for c_idx, (_, src_frame_idx, png_bytes) in enumerate(all_face_crops):
            try:
                with Image.open(io.BytesIO(png_bytes)) as fim:
                    fimg = fim.convert("RGB")
                fimg.thumbnail((min(slot_w - 10, face_cell_size), face_cell_size - 4), Image.Resampling.LANCZOS)
                x0 = c_idx * slot_w
                canvas.paste(fimg, (x0 + (slot_w - fimg.width) // 2, y_strip + 22))
                draw.rectangle([x0 + 4, y_strip + 2, x0 + 195, y_strip + 20], fill=(10, 45, 70))
                draw.text((x0 + 8, y_strip + 4), f"{title_prefix} Face (from #{src_frame_idx})", fill=(140, 235, 255))
            except Exception:
                continue

    buf = io.BytesIO()
    canvas.save(buf, format="JPEG", quality=jpeg_quality)
    b64 = base64.b64encode(buf.getvalue()).decode("ascii")
    return f"data:image/jpeg;base64,{b64}", {
        "frames_used": used_rels,
        "face_crops": len(all_face_crops),
        "has_detected_face": bool(all_face_crops),
        "digest": compute_files_digest(valid),
    }


def build_boundary_collage(
    frame_a: str | Path,
    frame_b: str | Path,
    seconds_a: float,
    seconds_b: float,
    *,
    cell_w: int = 512,
    cell_h: int = 340,
    face_cell_size: int = 210,
) -> tuple[str | None, dict[str, Any]]:
    """为合集镜头边界判定生成【Frame A vs Frame B 并排对照 + 面部特写】拼图。"""
    pa, pb = resolve_path(frame_a), resolve_path(frame_b)
    if not pa.exists() or not pb.exists():
        return None, {"digest": ""}

    faces_a = _get_face_crops_for_file(pa)[:1]
    faces_b = _get_face_crops_for_file(pb)[:1]
    has_faces = bool(faces_a or faces_b)
    strip_h = (face_cell_size + 26) if has_faces else 0

    canvas = Image.new("RGB", (cell_w * 2, cell_h + strip_h), (18, 18, 18))
    draw = ImageDraw.Draw(canvas)

    for idx, (p, label) in enumerate(((pa, f"Frame A ({seconds_a:.1f}s)"), (pb, f"Frame B ({seconds_b:.1f}s)"))):
        try:
            with Image.open(p) as im:
                img = im.convert("RGB")
            img.thumbnail((cell_w - 8, cell_h - 26), Image.Resampling.LANCZOS)
            x0 = idx * cell_w
            canvas.paste(img, (x0 + (cell_w - img.width) // 2, 24))
            draw.rectangle([x0 + 4, 2, x0 + 230, 22], fill=(0, 0, 0))
            draw.text((x0 + 8, 5), label, fill=(255, 220, 80))
        except Exception:
            return None, {"digest": ""}

    if has_faces:
        y_strip = cell_h
        for idx, (flist, label) in enumerate(((faces_a, "Face A"), (faces_b, "Face B"))):
            if not flist:
                continue
            try:
                with Image.open(io.BytesIO(flist[0][1])) as fim:
                    fimg = fim.convert("RGB")
                fimg.thumbnail((face_cell_size, face_cell_size - 4), Image.Resampling.LANCZOS)
                x0 = idx * cell_w
                canvas.paste(fimg, (x0 + (cell_w - fimg.width) // 2, y_strip + 22))
                draw.rectangle([x0 + 4, y_strip + 2, x0 + 160, y_strip + 20], fill=(10, 45, 70))
                draw.text((x0 + 8, y_strip + 4), label, fill=(140, 235, 255))
            except Exception:
                continue

    buf = io.BytesIO()
    canvas.save(buf, format="JPEG", quality=86)
    b64 = base64.b64encode(buf.getvalue()).decode("ascii")
    return f"data:image/jpeg;base64,{b64}", {
        "has_face_a": bool(faces_a),
        "has_face_b": bool(faces_b),
        "digest": compute_files_digest([pa, pb]),
    }


def _render_hd_frame_b64(
    path: Path,
    *,
    tag: str,
    face_bbox: list[float] | None = None,
    box_color: tuple[int, int, int] = (0, 220, 255),
    max_side: int = 896,
    jpeg_quality: int = 90,
) -> str | None:
    """编码高清单帧图片；若有对应人脸锚框则在图上绘制 `[T-Face]` / `[C-Face]` 定位框。"""
    try:
        with Image.open(path) as im:
            orig_w, orig_h = im.size
            img = im.convert("RGB")
        if orig_w <= 0 or orig_h <= 0:
            return None
        scale = min(1.0, float(max_side) / float(max(orig_w, orig_h)))
        if scale < 1.0:
            nw = max(16, int(round(orig_w * scale)))
            nh = max(16, int(round(orig_h * scale)))
            img = img.resize((nw, nh), Image.Resampling.LANCZOS)
        else:
            nw, nh = orig_w, orig_h

        draw = ImageDraw.Draw(img)
        if face_bbox and len(face_bbox) == 4:
            x1 = max(2, min(nw - 4, int(round(face_bbox[0] * scale))))
            y1 = max(2, min(nh - 4, int(round(face_bbox[1] * scale))))
            x2 = max(x1 + 8, min(nw - 2, int(round(face_bbox[2] * scale))))
            y2 = max(y1 + 8, min(nh - 2, int(round(face_bbox[3] * scale))))
            draw.rectangle([x1, y1, x2, y2], outline=box_color, width=3)
            label_y = max(2, y1 - 18)
            draw.rectangle([x1, label_y, min(nw - 2, x1 + 88), label_y + 16], fill=box_color)
            draw.text((x1 + 4, label_y + 2), tag, fill=(10, 10, 10))
        else:
            draw.rectangle([4, 4, 150, 24], fill=(0, 0, 0))
            draw.text((8, 7), tag, fill=box_color)

        buf = io.BytesIO()
        img.save(buf, format="JPEG", quality=jpeg_quality)
        b64 = base64.b64encode(buf.getvalue()).decode("ascii")
        return f"data:image/jpeg;base64,{b64}"
    except Exception:
        return None


def _select_prioritized_paths(
    all_paths: list[str | Path],
    priority_paths: list[str | Path | None],
    limit: int,
) -> list[Path]:
    chosen: list[Path] = []
    seen: set[str] = set()
    for raw in list(priority_paths) + list(all_paths):
        if not raw:
            continue
        p = resolve_path(raw)
        if not (p.exists() and p.is_file()):
            continue
        key = str(p.resolve())
        if key in seen:
            continue
        seen.add(key)
        chosen.append(p)
        if len(chosen) >= limit:
            break
    return chosen


def build_pairwise_evidence_package(
    frame_paths: list[str | Path],
    candidate: dict[str, Any],
    *,
    max_target_frames: int = 3,
    max_cand_previews: int = 4,
    max_side: int = 896,
    jpeg_quality: int = 90,
) -> dict[str, Any]:
    """构建 V4 1v1 Pairwise 高清多图比对包：仿射对齐人脸并排特写 + 带人脸锚框的高清原帧。"""
    cand_previews = list(candidate.get("previews") or [])
    face_pair_b64: str | None = None
    face_meta: dict[str, Any] = {
        "has_target_face": False,
        "has_cand_face": False,
        "best_face_cos": candidate.get("face_similarity"),
        "target_frame": None,
        "cand_preview": None,
        "target_bbox": None,
        "cand_bbox": None,
    }
    try:
        try:
            from .scene_decoupler import build_aligned_face_pair_image
        except ImportError:
            from scene_decoupler import build_aligned_face_pair_image  # type: ignore
        raw_bytes, meta = build_aligned_face_pair_image(frame_paths, cand_previews, face_size=240)
        if isinstance(meta, dict):
            face_meta.update(meta)
        if raw_bytes:
            face_pair_b64 = "data:image/jpeg;base64," + base64.b64encode(raw_bytes).decode("ascii")
    except Exception:
        pass

    geom_pair = candidate.get("best_geom_pair") if isinstance(candidate.get("best_geom_pair"), (list, tuple)) else None
    geom_t = geom_pair[0] if geom_pair and len(geom_pair) >= 2 else None
    geom_c = geom_pair[1] if geom_pair and len(geom_pair) >= 2 else None

    chosen_targets = _select_prioritized_paths(
        frame_paths,
        [face_meta.get("target_frame"), geom_t],
        max(1, max_target_frames),
    )
    chosen_cands = _select_prioritized_paths(
        cand_previews,
        [face_meta.get("cand_preview"), candidate.get("matched_preview"), geom_c],
        max(1, max_cand_previews),
    )

    t_face_resolved = str(resolve_path(face_meta["target_frame"]).resolve()) if face_meta.get("target_frame") else None
    c_face_resolved = str(resolve_path(face_meta["cand_preview"]).resolve()) if face_meta.get("cand_preview") else None

    target_images_b64: list[str] = []
    target_rels: list[str] = []
    for idx, tp in enumerate(chosen_targets, 1):
        resolved_str = str(tp.resolve())
        bbox = face_meta.get("target_bbox") if t_face_resolved == resolved_str else None
        tag = "[T-Face]" if bbox else f"Target#{idx}"
        b64 = _render_hd_frame_b64(
            tp,
            tag=tag,
            face_bbox=bbox,
            box_color=(0, 225, 255),
            max_side=max_side,
            jpeg_quality=jpeg_quality,
        )
        if b64:
            target_images_b64.append(b64)
            try:
                target_rels.append(str(tp.resolve().relative_to(ROOT)).replace("\\", "/"))
            except ValueError:
                target_rels.append(str(tp).replace("\\", "/"))

    cand_images_b64: list[str] = []
    cand_rels: list[str] = []
    for idx, cp in enumerate(chosen_cands, 1):
        resolved_str = str(cp.resolve())
        bbox = face_meta.get("cand_bbox") if c_face_resolved == resolved_str else None
        tag = "[C-Face]" if bbox else f"Cand#{idx}"
        b64 = _render_hd_frame_b64(
            cp,
            tag=tag,
            face_bbox=bbox,
            box_color=(255, 210, 60),
            max_side=max_side,
            jpeg_quality=jpeg_quality,
        )
        if b64:
            cand_images_b64.append(b64)
            try:
                cand_rels.append(str(cp.resolve().relative_to(ROOT)).replace("\\", "/"))
            except ValueError:
                cand_rels.append(str(cp).replace("\\", "/"))

    digest = compute_files_digest([*chosen_targets, *chosen_cands])
    return {
        "face_pair_b64": face_pair_b64,
        "target_images_b64": target_images_b64,
        "candidate_images_b64": cand_images_b64,
        "target_files": target_rels,
        "candidate_files": cand_rels,
        "face_meta": face_meta,
        "digest": digest,
    }
