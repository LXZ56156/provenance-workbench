#!/usr/bin/env python3
"""Upgrade catalog.sqlite scene_search FTS5 virtual table to index descriptions."""
import sqlite3
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
DB_PATH = ROOT / "data" / "catalog.sqlite"

def upgrade_fts():
    print(f"Connecting to {DB_PATH}...")
    conn = sqlite3.connect(DB_PATH)
    cur = conn.cursor()
    
    start_time = time.time()
    
    # 1. Drop existing scene_search virtual table
    print("Dropping existing scene_search table...")
    cur.execute("DROP TABLE IF EXISTS scene_search")
    
    # 2. Create new scene_search table with description
    print("Creating new scene_search virtual table with description...")
    cur.execute("""
    CREATE VIRTUAL TABLE scene_search USING fts5(
        scene_id UNINDEXED,
        title,
        movie_title,
        series,
        performers,
        description,
        studio_id UNINDEXED,
        tokenize='unicode61 remove_diacritics 2'
    )
    """)
    
    # 3. Populate scene_search with data from scenes and scene_performers
    print("Rebuilding scene_search index with descriptions...")
    cur.execute("""
    INSERT INTO scene_search (scene_id, title, movie_title, series, performers, description, studio_id)
    SELECT 
        s.id, 
        COALESCE(s.title, ''), 
        COALESCE(s.movie_title, ''), 
        COALESCE(s.series, ''),
        COALESCE((
            SELECT GROUP_CONCAT(p.name, ' ') 
            FROM scene_performers sp
            JOIN performers p ON p.id = sp.performer_id 
            WHERE sp.scene_id = s.id
        ), ''), 
        COALESCE(s.description, ''),
        s.studio_id
    FROM scenes s
    """)
    
    conn.commit()
    elapsed = time.time() - start_time
    print(f"Done in {elapsed:.2f}s!")
    
    # 4. Verify count and test sample queries
    cur.execute("SELECT COUNT(*) FROM scene_search")
    count = cur.fetchone()[0]
    print(f"Total rows in scene_search: {count}")
    
    test_keywords = ["lingerie", "leather", "couch", "oil", "stockings", "boots"]
    print("\n--- Testing FTS5 Keyword Queries (Clothing / Props) ---")
    for kw in test_keywords:
        t0 = time.time()
        cur.execute("""
        SELECT scene_id, studio_id, title, rank 
        FROM scene_search 
        WHERE scene_search MATCH ? 
        ORDER BY rank LIMIT 5
        """, (f'description:"{kw}"',))
        rows = cur.fetchall()
        t_ms = (time.time() - t0) * 1000
        print(f"Query [description:\"{kw}\"] -> {len(rows)} matches in {t_ms:.2f} ms")
        for r in rows[:2]:
            print(f"   - {r[0]} ({r[1]}): {r[2]} (rank: {r[3]:.2f})")
            
    conn.close()

if __name__ == "__main__":
    upgrade_fts()
