#!/usr/bin/env python3
"""
Build high-precision cross-studio equivalent scene groups.

Key safeguards against false merges:
  1. Never merge two distinct scenes from the same studio unless title AND
     female actors AND runtime all match.
  2. Never merge two distinct official series/movie releases (e.g. Evil Angel
     2013 "Anal Starlets #02" vs 2015 "Anal Interviews") via transitive chaining.
  3. Combine three independent signals: female actor set, runtime proximity,
     and (visual embedding similarity OR official description phrase overlap).
  4. Use 1-to-1 best-match pairing between source studio and target collection
     so coincidental runtime collisions on prolific performers do not chain.

Output:
  data/catalog-explorer/scene-equivalents.json
"""
import json
import os
import re
import sqlite3
from collections import defaultdict
from datetime import datetime, timezone

import numpy as np

ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), '..'))
CATALOG_DB = os.path.join(ROOT, 'data', 'catalog.sqlite')
MIKE_SET_PATH = os.path.join(ROOT, 'data', 'catalog-explorer', 'mike-scene-set.json')
VIS_META_PATH = os.path.join(ROOT, 'data', 'visual', 'mike_previews_index.json')
VIS_BIN_PATH = os.path.join(ROOT, 'data', 'visual', 'mike_previews_index.bin')
OUT_PATH = os.path.join(ROOT, 'data', 'catalog-explorer', 'scene-equivalents.json')

MALE_PERFORMERS = {
    'mike adriano', 'mick blue', 'manuel ferrara', 'james deen', 'johnny sins',
    'mark wood', 'toni ribas', 'ramon nomar', 'steve holmes', 'alex legend',
    'chris strokes', 'eric everhard', 'kieran lee', 'keiran lee', 'logan long',
    'danny mountain', 'jonni darkko', 'nacho vidal', 'rocco siffredi', 'david perry',
    'vince voyeur', 'jules jordan', 'bryan gozzling', 'stirling cooper', 'zac wild',
    'mr. anal', 'tommy pistol', 'scott nails', 'xander corvus', 'ramon', 'karlo karrera',
}

DESC_STOP = {
    'the', 'a', 'an', 'and', 'with', 'for', 'of', 'in', 'on', 'at', 'to', 'by',
    'from', 'that', 'this', 'she', 'he', 'it', 'her', 'his', 'is', 'are', 'was',
    'were', 'be', 'as', 'or', 'but', 'not', 'all', 'up', 'out', 'into', 'gets',
    'get', 'has', 'have', 'had', 'who', 'what', 'when', 'more', 'some', 'very',
    'mike', 'adriano', 'director', 'pervcity', 'evil', 'angel', 'trueanal',
    'anal', 'ass', 'asshole', 'cock', 'dick', 'pussy', 'sex', 'fuck', 'fucked',
    'fucking', 'slut', 'whore', 'babe', 'girl', 'big', 'tight', 'hot', 'sexy',
    'hardcore', 'cum', 'load', 'mouth', 'deep', 'throat', 'blowjob', 'gape',
    'gaping', 'horny', 'nasty', 'ready', 'first', 'time', 'love', 'loves',
}

MONTHS = {
    'jan': 1, 'feb': 2, 'mar': 3, 'apr': 4, 'may': 5, 'jun': 6,
    'jul': 7, 'aug': 8, 'sep': 9, 'oct': 10, 'nov': 11, 'dec': 12,
}


def normalize_date(value):
    text = re.sub(r'\s+', ' ', str(value or '')).strip()
    if not text:
        return None
    m = re.match(r'^(\d{4})-(\d{2})-(\d{2})$', text)
    if m:
        return f'{m.group(1)}-{m.group(2)}-{m.group(3)}'
    m = re.match(r'^(\d{2})-(\d{2})-(\d{4})$', text)
    if m:
        return f'{m.group(3)}-{m.group(1)}-{m.group(2)}'
    m = re.match(r'^(\d{1,2})(?:st|nd|rd|th)?\s+([A-Za-z]{3})[a-z]*\s+(\d{4})$', text)
    if m:
        mo = MONTHS.get(m.group(2).lower())
        if mo:
            return f'{m.group(3)}-{mo:02d}-{int(m.group(1)):02d}'
    m = re.match(r'^([A-Za-z]{3})[a-z]*\s+(\d{1,2}),?\s+(\d{4})$', text)
    if m:
        mo = MONTHS.get(m.group(1).lower())
        if mo:
            return f'{m.group(3)}-{mo:02d}-{int(m.group(2)):02d}'
    return None


def parse_rt(value):
    if not value:
        return None
    parts = [int(x) for x in re.findall(r'\d+', str(value))]
    if len(parts) == 3:
        return parts[0] * 3600 + parts[1] * 60 + parts[2]
    if len(parts) == 2:
        return parts[0] * 60 + parts[1]
    return None


def extract_scene_number(title, movie_title, series):
    for text in (title, movie_title, series):
        if not text:
            continue
        m = re.search(r'\b(?:scene|sc)\s*[.#:_-]*\s*(\d{1,3})\b', str(text), re.I)
        if m:
            num = int(m.group(1))
            if num > 0:
                return num
    return None


def normalize_title(title):
    return re.sub(r'[^a-z0-9]+', ' ', str(title or '').lower()).strip()


def desc_tokens(text, actor_names):
    actor_words = set()
    for a in actor_names:
        for w in re.findall(r'[a-z]+', a.lower()):
            actor_words.add(w)
    words = re.findall(r'[a-z]{3,}', str(text or '').lower())
    return {w for w in words if w not in DESC_STOP and w not in actor_words}


def desc_similarity(toks1, toks2):
    if not toks1 or not toks2:
        return 0.0, 0
    inter = toks1 & toks2
    union = toks1 | toks2
    return (len(inter) / len(union)) if union else 0.0, len(inter)


def actor_name_match(fset1, fset2):
    if not fset1 or not fset2:
        return None
    if fset1 == fset2:
        return 'exact'
    if len(fset1) == len(fset2) == 1:
        a = next(iter(fset1))
        b = next(iter(fset2))
        a_first = a.split()[0]
        b_first = b.split()[0]
        if a_first == b_first and len(a_first) >= 4 and (a == a_first or b == b_first):
            return 'prefix'
    return None


class UnionFind:
    def __init__(self, items):
        self.parent = {x: x for x in items}

    def find(self, x):
        while self.parent[x] != x:
            self.parent[x] = self.parent[self.parent[x]]
            x = self.parent[x]
        return x

    def union(self, a, b):
        ra, rb = self.find(a), self.find(b)
        if ra != rb:
            self.parent[rb] = ra
            return True
        return False


def main():
    with open(MIKE_SET_PATH, 'r', encoding='utf-8') as f:
        mike_ids = {s['id'] for s in json.load(f).get('scenes', [])}

    scene_vecs = defaultdict(list)
    vecs = None
    if os.path.exists(VIS_META_PATH) and os.path.exists(VIS_BIN_PATH):
        with open(VIS_META_PATH, 'r', encoding='utf-8') as f:
            vmeta = json.load(f)
        dim = int(vmeta['dim'])
        count = int(vmeta['count'])
        vecs = np.fromfile(VIS_BIN_PATH, dtype=np.float32).reshape(count, dim)
        norms = np.linalg.norm(vecs, axis=1, keepdims=True)
        norms[norms == 0] = 1.0
        vecs = vecs / norms
        for idx, it in enumerate(vmeta.get('items', [])):
            sid = it.get('scene_id')
            if sid:
                scene_vecs[sid].append(idx)

    def max_vis_sim(s1, s2):
        if vecs is None:
            return None
        i1 = scene_vecs.get(s1)
        i2 = scene_vecs.get(s2)
        if not i1 or not i2:
            return None
        return float((vecs[i1] @ vecs[i2].T).max())

    conn = sqlite3.connect(CATALOG_DB)
    conn.row_factory = sqlite3.Row
    rows = conn.execute("""
        SELECT id, studio_id, title, date, runtime, runtime_seconds,
               models_json, all_actors_json, movie_title, series, url, description
        FROM scenes
    """).fetchall()

    scenes = {}
    mike_list = []
    for r in rows:
        sid = r['id']
        if sid not in mike_ids:
            continue
        actors = json.loads(r['models_json'] or '[]') or json.loads(r['all_actors_json'] or '[]')
        females = frozenset(a.strip().lower() for a in actors if a and a.strip().lower() not in MALE_PERFORMERS)
        rt = r['runtime_seconds'] or parse_rt(r['runtime'])
        date_iso = normalize_date(r['date'])
        item = {
            'id': sid,
            'studio_id': r['studio_id'],
            'title': r['title'] or '',
            'date_iso': date_iso,
            'rt': rt,
            'females': females,
            'first_names': frozenset(f.split()[0] for f in females if f and len(f.split()[0]) >= 4),
            'movie_title': r['movie_title'] or '',
            'series': r['series'] or '',
            'scene_number': extract_scene_number(r['title'], r['movie_title'], r['series']),
            'desc_tokens': desc_tokens(r['description'], females),
            'is_bonus': bool(re.search(r'\b(?:bonus|bts)\b', r['title'] or '', re.I)),
            'url': r['url'] or '',
        }
        scenes[sid] = item
        mike_list.append(item)

    by_first = defaultdict(list)
    for item in mike_list:
        for fn in item['first_names']:
            by_first[fn].append(item)

    # Score candidate cross-studio pairs
    candidate_pairs = []
    seen_pairs = set()
    for fn, items in by_first.items():
        if len(items) < 2:
            continue
        for i in range(len(items)):
            for j in range(i + 1, len(items)):
                a = items[i]
                b = items[j]
                if a['id'] == b['id']:
                    continue
                if a['studio_id'] == b['studio_id']:
                    continue
                if a['is_bonus'] or b['is_bonus']:
                    continue
                pair_key = (a['id'], b['id']) if a['id'] < b['id'] else (b['id'], a['id'])
                if pair_key in seen_pairs:
                    continue
                seen_pairs.add(pair_key)

                if not a['rt'] or not b['rt'] or a['rt'] < 120 or b['rt'] < 120:
                    continue
                rt_diff = abs(a['rt'] - b['rt'])
                if rt_diff > 35:
                    continue

                actor_kind = actor_name_match(a['females'], b['females'])
                if not actor_kind:
                    continue

                vis = max_vis_sim(a['id'], b['id'])
                dj, d_shared = desc_similarity(a['desc_tokens'], b['desc_tokens'])
                nt_a = normalize_title(re.sub(r'\s*-\s*ALLANAL$', '', a['title'], flags=re.I))
                nt_b = normalize_title(re.sub(r'\s*-\s*ALLANAL$', '', b['title'], flags=re.I))
                title_exact = bool(nt_a and nt_a == nt_b)

                matched_by = None
                if title_exact and actor_kind == 'exact' and rt_diff <= 15:
                    matched_by = 'title_actor_rt'
                elif actor_kind == 'exact':
                    if rt_diff <= 3 and (vis is None or vis >= 0.60) and (d_shared >= 2 or (vis is not None and vis >= 0.78)):
                        matched_by = 'exact_rt_vis_desc'
                    elif rt_diff <= 10 and vis is not None and vis >= 0.82 and d_shared >= 1:
                        matched_by = 'rt_vis_desc'
                    elif rt_diff <= 25 and vis is not None and vis >= 0.87 and d_shared >= 2:
                        matched_by = 'rt_vis_strong_desc'
                    elif rt_diff <= 25 and d_shared >= 6 and dj >= 0.14 and (vis is None or vis >= 0.75):
                        matched_by = 'desc_overlap_rt'
                elif actor_kind == 'prefix':
                    if rt_diff <= 25 and vis is not None and vis >= 0.88 and d_shared >= 2:
                        matched_by = 'prefix_vis_desc'

                if not matched_by:
                    continue

                score = (35 - rt_diff) * 2 + (vis or 0.7) * 50 + min(d_shared, 10) * 4 + (20 if title_exact else 0)
                candidate_pairs.append((score, a['id'], b['id'], matched_by, rt_diff, vis, d_shared))

    # Greedy 1-to-1 per studio pair: for a given scene, at most 1 partner per other studio,
    # and never merge two distinct official movie_title scenes into the same group.
    candidate_pairs.sort(key=lambda x: -x[0])
    uf = UnionFind(scenes.keys())
    group_studios = {sid: {scenes[sid]['studio_id']} for sid in scenes}
    group_movies = {sid: ({scenes[sid]['movie_title']} if scenes[sid]['movie_title'] else set()) for sid in scenes}
    edges = []

    for score, id_a, id_b, method, rt_diff, vis, d_shared in candidate_pairs:
        ra, rb = uf.find(id_a), uf.find(id_b)
        if ra == rb:
            continue
        # Disallow merging if both groups already share any studio (prevents same-studio chaining)
        if group_studios[ra] & group_studios[rb]:
            continue
        # Disallow merging two distinct non-empty movie_title releases (e.g. 2 different Evil Angel DVDs)
        if group_movies[ra] and group_movies[rb] and group_movies[ra] != group_movies[rb]:
            continue
        if uf.union(ra, rb):
            new_root = uf.find(ra)
            group_studios[new_root] = group_studios[ra] | group_studios[rb]
            group_movies[new_root] = group_movies[ra] | group_movies[rb]
            edges.append((min(id_a, id_b), max(id_a, id_b), method, rt_diff, round(vis, 4) if vis is not None else None))

    groups_map = defaultdict(list)
    for sid in scenes:
        groups_map[uf.find(sid)].append(sid)

    def canonical_score(item):
        has_series = 1 if (item['series'] or item['movie_title']) else 0
        is_evilangel = 1 if item['studio_id'] == 'evilangel' else 0
        date_val = item['date_iso'] or '9999-99-99'
        return (-has_series, -is_evilangel, date_val, item['id'])

    multi_groups = []
    for root_id, members in groups_map.items():
        if len(members) < 2:
            continue
        member_items = [scenes[m] for m in members]
        member_items.sort(key=canonical_score)
        canonical = member_items[0]
        group_id = f"eq:{canonical['id']}"

        series_list = sorted({m['series'] for m in member_items if m['series']})
        movie_list = sorted({m['movie_title'] for m in member_items if m['movie_title']})
        studios = sorted({m['studio_id'] for m in member_items})

        group_edges = [e for e in edges if uf.find(e[0]) == root_id]
        multi_groups.append({
            'group_id': group_id,
            'canonical_scene_id': canonical['id'],
            'studios': studios,
            'series_list': series_list,
            'movie_list': movie_list,
            'members': [
                {
                    'scene_id': m['id'],
                    'studio_id': m['studio_id'],
                    'title': m['title'],
                    'date_iso': m['date_iso'],
                    'runtime_seconds': m['rt'],
                    'series': m['series'] or None,
                    'movie_title': m['movie_title'] or None,
                    'scene_number': m['scene_number'],
                    'is_canonical': m['id'] == canonical['id'],
                }
                for m in member_items
            ],
            'edges': [
                {'a': e[0], 'b': e[1], 'method': e[2], 'rt_diff': e[3], 'visual_sim': e[4]}
                for e in group_edges
            ],
        })

    multi_groups.sort(key=lambda g: g['group_id'])
    payload = {
        'schema_version': 1,
        'generated_at_utc': datetime.now(timezone.utc).isoformat(),
        'total_mike_scenes': len(scenes),
        'equivalent_groups_count': len(multi_groups),
        'equivalent_scenes_count': sum(len(g['members']) for g in multi_groups),
        'groups': multi_groups,
    }
    os.makedirs(os.path.dirname(OUT_PATH), exist_ok=True)
    with open(OUT_PATH, 'w', encoding='utf-8') as f:
        json.dump(payload, f, ensure_ascii=False, indent=2)

    print(json.dumps({
        'out': 'data/catalog-explorer/scene-equivalents.json',
        'total_mike_scenes': payload['total_mike_scenes'],
        'equivalent_groups_count': payload['equivalent_groups_count'],
        'equivalent_scenes_count': payload['equivalent_scenes_count'],
        'edges_count': len(edges),
    }, indent=2))


if __name__ == '__main__':
    main()
