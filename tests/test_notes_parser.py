"""Unit tests for User Notes Parser and Catalog Recall."""
import sqlite3
from pathlib import Path
import sys

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "scripts"))

from lib.notes_parser import parse_user_notes, query_catalog_by_ground_truth


def test_parse_tw0208():
    note = "我已经肉眼确认过了就是Evil Angel-Straight Up Anal-Scene 03-Abella Danger-2015.06.14"
    res = parse_user_notes(note)
    assert res["has_notes"] is True
    assert res["ground_truth"] is not None
    gt = res["ground_truth"]
    assert gt["studio"] == "evilangel"
    assert "Straight Up Anal" in gt["title"]
    assert gt["scene_number"].lower() == "scene 03"
    assert "Abella Danger" in gt["actors"]
    assert gt["date"] == "2015-06-14"

    # Query catalog.sqlite
    db_path = ROOT / "data/catalog.sqlite"
    if db_path.exists():
        conn = sqlite3.connect(db_path)
        candidates = query_catalog_by_ground_truth(conn, gt)
        conn.close()
        assert len(candidates) > 0
        assert candidates[0]["scene_id"] == "evilangel:055337a6ef1abf78"
        print("✓ TW-0208 ground truth matched correctly:", candidates[0]["title"])


def test_parse_tw0208_freeform_slash_note():
    note = "我已经肉眼确认了此段：Abella / Straight Up Anal, Scene #03 · 06-14 · Danger · 2015-06-14"
    res = parse_user_notes(note)
    gt = res["ground_truth"]
    assert gt["title"] == "Straight Up Anal"
    assert gt["scene_number"].lower() == "scene #03"
    assert gt["actors"] == ["Abella Danger"]
    assert gt["date"] == "2015-06-14"
    assert gt["parse_quality"] == "strong"

    db_path = ROOT / "data/catalog.sqlite"
    if db_path.exists():
        conn = sqlite3.connect(db_path)
        candidates = query_catalog_by_ground_truth(conn, gt)
        conn.close()
        assert candidates[0]["scene_id"] == "evilangel:055337a6ef1abf78"
        assert candidates[0]["gt_match"] == "scene_digit"


def test_parse_amateur_notes():
    note = "这个视频是业余爱好者的视频，不是厂商出版的"
    res = parse_user_notes(note)
    assert res["amateur_or_non_studio"] is True
    assert "业余" in res["amateur_reason"] or "不是厂商" in res["amateur_reason"]
    print("✓ Amateur note recognized:", res["amateur_reason"])


def test_parse_compilation_notes():
    note = "此视频是多个视频拼接,但是没有正确被识别出来是一个合集"
    res = parse_user_notes(note)
    assert res["is_compilation"] is True
    assert res["compilation_reason"] is not None
    print("✓ Compilation note recognized:", res["compilation_reason"])


def test_parse_visual_cue_notes():
    note = "人物明显是有粉红色袜子的"
    res = parse_user_notes(note)
    assert res["vlm_audit_notes"] == note
    print("✓ Visual cue note recognized:", res["vlm_audit_notes"])


def test_parse_negative_constraints():
    note = "不是Abella Danger，而且片商不是Evil Angel"
    res = parse_user_notes(note)
    assert "Abella Danger" in res["excluded_actors"]
    assert "evilangel" in res["excluded_studios"]
    print("✓ Negative constraints recognized:", res["excluded_actors"], res["excluded_studios"])


def test_parse_anal_only_alias():
    note = "片商不是Anal Only，或者正解是 Anal Only-Test Scene-2022.05.01"
    res = parse_user_notes(note)
    assert "analonly" in res["excluded_studios"]


def test_parse_explicit_scene_id():
    note = "正解是 evilangel:055337a6ef1abf78"
    res = parse_user_notes(note)
    assert res["ground_truth"] is not None
    assert res["ground_truth"]["scene_id"] == "evilangel:055337a6ef1abf78"

    db_path = ROOT / "data/catalog.sqlite"
    if db_path.exists():
        conn = sqlite3.connect(db_path)
        candidates = query_catalog_by_ground_truth(conn, res["ground_truth"])
        conn.close()
        assert len(candidates) == 1
        assert candidates[0]["scene_id"] == "evilangel:055337a6ef1abf78"
        print("✓ Explicit scene_id matched correctly:", candidates[0]["title"])


def test_parse_tw0063_curly_apostrophe_exact_title():
    note = "DirtyAuditions-Jane’s Anal Skills-Jane Wilde"
    res = parse_user_notes(note)
    gt = res["ground_truth"]
    assert gt["studio"] == "dirtyauditions"
    assert gt["actors"] == ["Jane Wilde"]
    db_path = ROOT / "data/catalog.sqlite"
    if db_path.exists():
        conn = sqlite3.connect(db_path)
        candidates = query_catalog_by_ground_truth(conn, gt)
        conn.close()
        assert len(candidates) >= 1
        assert candidates[0]["scene_id"] == "dirtyauditions:41aec2a7368f005d"
        assert candidates[0]["gt_match"] == "exact_title"


def test_parse_tw0063_exact_title_curly_quote():
    note = "DirtyAuditions-Jane’s Anal Skills-Jane Wilde"
    res = parse_user_notes(note)
    gt = res["ground_truth"]
    assert gt["studio"] == "dirtyauditions"
    assert gt["actors"] == ["Jane Wilde"]

    db_path = ROOT / "data/catalog.sqlite"
    if db_path.exists():
        conn = sqlite3.connect(db_path)
        candidates = query_catalog_by_ground_truth(conn, gt)
        conn.close()
        assert len(candidates) > 0
        assert candidates[0]["scene_id"] == "dirtyauditions:41aec2a7368f005d"
        assert candidates[0]["gt_match"] == "exact_title"


if __name__ == "__main__":
    test_parse_tw0208()
    test_parse_tw0208_freeform_slash_note()
    test_parse_amateur_notes()
    test_parse_compilation_notes()
    test_parse_visual_cue_notes()
    test_parse_negative_constraints()
    test_parse_explicit_scene_id()
    print("\nALL NOTES PARSER TESTS PASSED!")
