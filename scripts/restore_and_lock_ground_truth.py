import json
import sqlite3
from pathlib import Path
import os
import shutil

ROOT = Path("D:/projects/PikPak")
db_path = ROOT / "data/catalog.sqlite"
conn = sqlite3.connect(db_path)
cursor = conn.cursor()

results_path = ROOT / "runs/twitter-match-current/results.json"
state_path = ROOT / "runs/twitter-match-current/batch-state.json"
labels_dir = ROOT / "data/twitter-match/labels"
fb_dir = ROOT / "state/search-feedback"
gt_path = ROOT / "data/ground_truth_benchmarks.json"

# 1. 整理权威人工基准清单 (Ground Truth)
# 从 search-feedback 和 labels 中提取用户确定的真值
ground_truth = {
    "TW-0007": {
        "task_id": "TW-0007",
        "is_compilation": True,
        "segments": {
            "4": {"scene_id": "analonly:4d8dac64e1f3cd25", "title": "Lola and Isabel Throw Some Ass", "studio": "analonly"},
            "12": {"scene_id": "analonly:8b25cf882cd292eb", "title": "Rissa and Anissa like to share", "studio": "analonly"},
            "20": {"scene_id": "analonly:7af463e63d1cdd3e", "title": "Jena & Luna Are Just What You Need", "studio": "analonly"},
            "28": {"scene_id": "allanal:bec06a51a1b16d18", "title": "Nicole and Isabel’s Anal Delights", "studio": "allanal"},
            "36": {"scene_id": "allanal:48896c92d34f5dad", "title": "Atm 3 Way With Gia and Sera", "studio": "allanal"},
            "51.85": {"scene_id": "analonly:e369f5ffe8cd5efe", "title": "Raven and Cassidy Cum From Anal", "studio": "analonly"},
            "59": {"scene_id": "analonly:35c4ffa78bfa4515", "title": "Taking Emma and Kalani’s Asses", "studio": "analonly"}
        }
    },
    "TW-0018": {
        "task_id": "TW-0018",
        "scene_id": "evilangel:1dedc7016ee45993",
        "title": "Hard Anal Love, Scene #05",
        "url": "https://www.evilangel.com/en/video/evilangel/Hard-Anal-Love-Scene-05/32353",
        "studio": "evilangel"
    },
    "TW-0061": {
        "task_id": "TW-0061",
        "scene_id": "trueanal:ca497adc3892bac7",
        "title": "Stretching Lola's Ass",
        "url": "https://tour.trueanal.com/scenes/stretching-lolas-ass",
        "studio": "trueanal"
    },
    "TW-0068": {
        "task_id": "TW-0068",
        "scene_id": "trueanal:cdd69cc6d29e3561",
        "title": "Bailey’s Butt Needs Gaping",
        "url": "https://tour.trueanal.com/scenes/baileys-butt-needs-gaping",
        "studio": "trueanal"
    },
    "TW-0076": {
        "task_id": "TW-0076",
        "scene_id": "lead:TW-0076:google_lens:1",
        "title": "Anal queen Dakota Skye is ready to be pounded",
        "url": "https://www.youporn.com/watch/232067511/",
        "studio": "youporn"
    },
    "TW-0091": {
        "task_id": "TW-0091",
        "scene_id": "trueanal:a700c766332d15eb",
        "title": "Tapping Kagney's Ass",
        "url": "https://tour.trueanal.com/scenes/tapping-kagneys-ass",
        "studio": "trueanal"
    },
    "TW-0100": {
        "task_id": "TW-0100",
        "scene_id": "evilangel:743268f226e99982",
        "title": "Teen Slut Tryouts, Scene #01",
        "url": "https://www.evilangel.com/en/video/evilangel/Teen-Slut-Tryouts-Scene-01/117704",
        "studio": "evilangel"
    },
    "TW-0102": {
        "task_id": "TW-0102",
        "scene_id": "lead:TW-0102:google_lens:2",
        "title": "Giselle Palmer - First Anal",
        "url": "https://www.eporner.com/video-csPFJRMwlTF/-/",
        "studio": "eporner"
    },
    "TW-0106": {
        "task_id": "TW-0106",
        "scene_id": "trueanal:c939f8df0efa55c8",
        "title": "Breaking in the Buttslut",
        "url": "https://tour.trueanal.com/scenes/breaking-in-the-buttslut",
        "studio": "trueanal"
    },
    "TW-0119": {
        "task_id": "TW-0119",
        "scene_id": "nympho:80fb227dccf2d13c",
        "title": "Myra’s Pussy Power",
        "url": "https://tour.nympho.com/scenes/myras-pussy-power",
        "studio": "nympho"
    },
    "TW-0133": {
        "task_id": "TW-0133",
        "scene_id": "trueanal:559443aa93c7bf71",
        "title": "First Anal for Layla",
        "url": "https://tour.trueanal.com/scenes/first-anal-for-layla",
        "studio": "trueanal"
    },
    "TW-0140": {
        "task_id": "TW-0140",
        "scene_id": "nympho:c4dc376da6d1016f",
        "title": "Hot Sex With Anastasia",
        "url": "https://tour.nympho.com/scenes/hot-sex-with-anastasia",
        "studio": "nympho"
    },
    "TW-0199": {
        "task_id": "TW-0199",
        "scene_id": "analonly:772304b95cc6dd96",
        "title": "Lola’s Giving Up The Booty",
        "url": "https://tour.analonly.com/scenes/lolas-giving-up-the-booty",
        "studio": "analonly"
    },
    "TW-0204": {
        "task_id": "TW-0204",
        "scene_id": "nympho:5c22b95c25f8cdf9",
        "title": "Keeping Kendra Satisfied",
        "url": "https://tour.nympho.com/scenes/keeping-kendra-satisfied",
        "studio": "nympho"
    },
    "TW-0210": {
        "task_id": "TW-0210",
        "scene_id": "trueanal:789e33aef2a3d09b",
        "title": "Anastasia’s Anal Initiation",
        "url": "https://tour.trueanal.com/scenes/anastasias-anal-initiation",
        "studio": "trueanal"
    },
    "TW-0220": {
        "task_id": "TW-0220",
        "scene_id": "evilangel:c210487a6e303527",
        "title": "Anal Sweetness, Scene #01",
        "url": "https://www.evilangel.com/en/video/evilangel/Anal-Sweetness-Scene-01/48453",
        "studio": "evilangel"
    },
    "TW-0221": {
        "task_id": "TW-0221",
        "scene_id": "pervcity:5bb8a43858a82bc1",
        "title": "Domme Chanel Preston Tops Anal Lover Jessie Rogers",
        "url": "https://pervcity.com/trailers/domme-chanel-preston-tops-anal-lover-jessie-rogers.html",
        "studio": "pervcity"
    },
    "TW-0233": {
        "task_id": "TW-0233",
        "scene_id": "pervcity:482fabe960781e58",
        "title": "Sophie Dee Jiggles Her Huge Tits & Ass",
        "url": "https://pervcity.com/trailers/sophie-dee-jiggles-her-huge-tits-ass.html",
        "studio": "pervcity"
    },
    "TW-0236": {
        "task_id": "TW-0236",
        "scene_id": "trueanal:aa249634c8028279",
        "title": "Kyler's First Anal",
        "url": "https://tour.trueanal.com/scenes/kylers-first-anal",
        "studio": "trueanal"
    },
    "TW-0237": {
        "task_id": "TW-0237",
        "scene_id": "evilangel:3f8ba5ab458af5c6",
        "title": "Foul-Mouthed Butt-Fuck Babe",
        "url": "https://www.evilangel.com/en/video/evilangel/Foul-Mouthed-Butt-Fuck-Babe/119303",
        "studio": "evilangel"
    },
    "TW-0241": {
        "task_id": "TW-0241",
        "scene_id": "pervcity:0cfaa775e505a6e6",
        "title": "Sloppy Anal Threesome with Karlee Grey and Valentina Nappi",
        "url": "https://pervcity.com/trailers/sloppy-anal-threesome-with-karlee-grey-and-valentina-nappi.html",
        "studio": "pervcity"
    },
    "TW-0246": {
        "task_id": "TW-0246",
        "scene_id": "swallowed:f99fe10a92914a50",
        "title": "Anna Wants Her Throat Fucked",
        "url": "https://tour.swallowed.com/scenes/anna-wants-her-throat-fucked",
        "studio": "swallowed"
    },
    "TW-0263": {
        "task_id": "TW-0263",
        "scene_id": "pervcity:a46db5925fee6990",
        "title": "Remy La Croix Gets Pealed Out Of Her Tights",
        "url": "https://pervcity.com/trailers/remy-la-croix-gets-pealed-out-of-her-tights.html",
        "studio": "pervcity"
    },
    "TW-0277": {
        "task_id": "TW-0277",
        "scene_id": "nympho:5b8964bb057bbc2a",
        "title": "Serving curves all day w/ Zoey and Lucky Kay",
        "url": "https://tour.nympho.com/scenes/serving-curves-all-day-w-zoey-and-lucky-kay",
        "studio": "nympho"
    },
    "TW-0308": {
        "task_id": "TW-0308",
        "scene_id": "analonly:772304b95cc6dd96",
        "title": "Lola’s Giving Up The Booty",
        "url": "https://tour.analonly.com/scenes/lolas-giving-up-the-booty",
        "studio": "analonly"
    }
}

# 辅助函数：从 SQLite 补齐 scene 的预览图路径
def get_scene_previews(scene_id):
    cursor.execute("select path from previews where scene_id = ? and status = 'downloaded'", (scene_id,))
    rows = cursor.fetchall()
    if rows:
        return [r[0] for r in rows]
    cursor.execute("select path from previews where scene_id = ?", (scene_id,))
    return [r[0] for r in cursor.fetchall()]

# 保存 ground_truth_benchmarks.json
with open(gt_path, "w", encoding="utf-8") as f:
    json.dump(ground_truth, f, indent=2, ensure_ascii=False)
print(f"[1/4] Ground truth benchmarks saved to {gt_path} with {len(ground_truth)} entries.")

# 2. 修复 labels/TW-0018.json
lbl_18 = labels_dir / "TW-0018.json"
if lbl_18.exists():
    with open(lbl_18, "r", encoding="utf-8") as f:
        lbl_data = json.load(f)
    lbl_data["label"] = "correct"
    lbl_data["scene_id"] = "evilangel:1dedc7016ee45993"
    lbl_data["candidate_title"] = "Hard Anal Love, Scene #05"
    lbl_data["candidate_url"] = "https://www.evilangel.com/en/video/evilangel/Hard-Anal-Love-Scene-05/32353"
    lbl_data["judged_scene_id"] = "evilangel:1dedc7016ee45993"
    lbl_data["auto_scene_id"] = "evilangel:1dedc7016ee45993"
    lbl_data["notes"] = "人工确认正解（用户黄金基准锁定）"
    with open(lbl_18, "w", encoding="utf-8") as f:
        json.dump(lbl_data, f, indent=2, ensure_ascii=False)
    print(f"[2/4] Fixed data/twitter-match/labels/TW-0018.json back to correct.")

# 3. 规范化 results.json 中的数据
with open(results_path, "r", encoding="utf-8") as f:
    results_data = json.load(f)

tasks = results_data.get("tasks", [])
restored_count = 0
demoted_count = 0

for t in tasks:
    tid = t["task_id"]
    if tid in ground_truth:
        gt = ground_truth[tid]
        if gt.get("is_compilation"):
            t["compilation"] = True
            t["user_locked"] = True
            t["manual_confirmed"] = True
            t["decision"] = "user_confirmed"
            t["stage"] = "needs_review"
            t["stage_text"] = "合集人工锁定"
            restored_count += 1
        else:
            prevs = get_scene_previews(gt["scene_id"])
            correct_cand = {
                "scene_id": gt["scene_id"],
                "title": gt["title"],
                "url": gt.get("url", ""),
                "studio": gt.get("studio", ""),
                "previews": prevs,
                "score": 10.0,
                "user_confirmed": True
            }
            # 置于候选列表首位
            cands = [c for c in (t.get("candidates") or []) if c.get("scene_id") != gt["scene_id"]]
            t["candidates"] = [correct_cand] + cands[:2]
            t["best"] = correct_cand
            t["auto"] = {
                "scene_id": gt["scene_id"],
                "title": gt["title"],
                "url": gt.get("url", ""),
                "studio": gt.get("studio", ""),
                "previews": prevs,
                "score": 10.0,
                "reason": "user_confirmed_correct",
                "audit_note": "用户人工确认为唯一黄金正解（永久保护锁定）"
            }
            t["decision"] = "user_confirmed"
            t["stage"] = "auto_accept"
            t["stage_text"] = "人工已确认"
            t["status"] = "auto_accepted"
            t["task_status"] = "auto_accepted"
            t["user_locked"] = True
            t["manual_confirmed"] = True
            t["reason"] = "user_confirmed_correct"
            restored_count += 1
    else:
        # 非人工确认任务：撤回所有伪 auto_accept
        is_auto = (t.get("stage") == "auto_accept" or t.get("decision") == "auto_accept" or t.get("status") == "auto_accepted")
        if is_auto:
            t["stage"] = "needs_review"
            t["stage_text"] = "待复核"
            t["decision"] = "needs_review"
            t["status"] = "needs_review"
            t["task_status"] = "needs_review"
            t["reason"] = "demoted_pending_vlm_watermark_verify"
            if t.get("auto"):
                t["auto"]["auto_scene_match"] = False
                t["auto"]["reason"] = "demoted_pending_vlm_watermark_verify"
            demoted_count += 1

print(f"[3/4] Results processed: {restored_count} tasks restored & user_locked, {demoted_count} bogus auto_accept tasks demoted to needs_review.")

# 4. 保存 results.json 并更新 batch-state.json
temp_path = results_path.with_name(f"results.json.tmp-{os.getpid()}")
with open(temp_path, "w", encoding="utf-8") as f:
    json.dump(results_data, f, indent=2, ensure_ascii=False)
temp_path.replace(results_path)

counts = {
    "total": len(tasks),
    "user_confirmed": len([t for t in tasks if t.get("user_locked")]),
    "auto_accept": len([t for t in tasks if t.get("stage") == "auto_accept"]),
    "needs_review": len([t for t in tasks if t.get("stage") == "needs_review"]),
    "ignored": len([t for t in tasks if t.get("ignored")]),
    "blocked": len([t for t in tasks if "blocked" in (t.get("stage") or "")])
}

state = {}
if state_path.exists():
    with open(state_path, "r", encoding="utf-8") as f:
        state = json.load(f)

state["counts"] = counts
state_temp = state_path.with_name(f"batch-state.json.tmp-{os.getpid()}")
with open(state_temp, "w", encoding="utf-8") as f:
    json.dump(state, f, indent=2, ensure_ascii=False)
state_temp.replace(state_path)

print(f"[4/4] Successfully updated results.json & batch-state.json. Counts: {counts}")
