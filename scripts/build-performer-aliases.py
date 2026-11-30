"""Build performer aliases and handle index in catalog.sqlite.

Mike Adriano core performers focused: Evil Angel, TrueAnal, AnalOnly,
AllAnal, Nympho, Swallowed, PervCity, Cum4k.
"""
import sqlite3
import re
import json
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
db_path = ROOT / "data" / "catalog.sqlite"
conn = sqlite3.connect(db_path)
c = conn.cursor()

# 1. Create performer_aliases table
c.execute("""
CREATE TABLE IF NOT EXISTS performer_aliases (
    performer_id TEXT NOT NULL,
    alias TEXT NOT NULL,
    source TEXT DEFAULT 'auto',
    PRIMARY KEY (performer_id, alias)
)
""")
c.execute("CREATE INDEX IF NOT EXISTS idx_alias_lower ON performer_aliases(lower(alias))")
conn.commit()

# 2. Extract base performers
performers = c.execute("SELECT id, name FROM performers").fetchall()
print(f"Total base performers: {len(performers)}")

def compact(s: str) -> str:
    return re.sub(r"[^a-z0-9]+", "", s.lower())

inserted = 0

# Known aliases for frequent Mike Adriano / Evil Angel / Hardcore performers
KNOWN_MANUAL_ALIASES = {
    "Lana Rhoades": ["Lana", "Amara Maple", "lanarhoades"],
    "Abella Danger": ["Abella", "thebelladanger", "abelladanger"],
    "Kendra Lust": ["Kendra", "kendralust"],
    "Kasey Kei": ["Kasey", "TS Kasey Kei", "kaseykei"],
    "Andylynn Payne": ["Andylynn", "TS Andylynn Payne", "andylynnpayne"],
    "Marica Hase": ["Marica", "maricahase"],
    "Gina Gerson": ["Gina", "Valentina", "ginagerson"],
    "Mea Melone": ["Mea", "meamelone"],
    "Cherry Kiss": ["Cherry", "cherrykiss"],
    "Aiden Starr": ["Aiden", "aidenstarr"],
    "Adriana Chechik": ["Adriana", "adrianachechik"],
    "Riley Reid": ["Riley", "rileyreid"],
    "Maitland Ward": ["Maitland", "maitlandward"],
    "Angela White": ["Angela", "angelawhite"],
    "Emily Willis": ["Emily", "emilywillis"],
    "Vicki Chase": ["Vicki", "vickichase"],
    "Anikka Albrite": ["Anikka", "anikkaalbrite"],
    "Chanel Preston": ["Chanel", "chanelpreston"],
    "Haley Reed": ["Haley", "haleyreed"],
    "Kagney Linn Karter": ["Kagney", "kagneylinnkarter"],
    "Karla Kush": ["Karla", "karlakush"],
    "Kissa Sins": ["Kissa", "kissasins"],
    "Mia Malkova": ["Mia", "miamalkova"],
    "Penny Pax": ["Penny", "pennypax"],
    "Reagan Foxx": ["Reagan", "reaganfoxx"],
    "Romana Rydlova": ["Romana", "romanarydlova"],
    "Sara Luvv": ["Sara", "saraluvv"],
    "Scarlet Red": ["Scarlet", "scarletred"],
    "Alexis Texas": ["Alexis", "alexistexas"],
    "Remy LaCroix": ["Remy", "remylacroix"],
    "Liya Silver": ["Lia Silver", "liyasilver", "liasilver"],
    "Alina Lopez": ["Alina", "alinalopez"],
    "Gia Derza": ["Gia", "giaderza"],
}

# 3. Populate aliases
for pid, name in performers:
    clean_name = name.strip()
    c_name = compact(clean_name)
    
    aliases = set()
    # a. Compact alias (useful for @handle and #hashtags)
    if len(c_name) >= 5 and c_name != clean_name.lower():
        aliases.add((c_name, "compact_handle"))
        
    # b. Strip TS prefix if any
    if clean_name.upper().startswith("TS "):
        sub = clean_name[3:].strip()
        if len(sub) >= 4:
            aliases.add((sub, "strip_prefix"))
            
    # c. Known manual dictionary
    for k_name, k_aliases in KNOWN_MANUAL_ALIASES.items():
        if clean_name.lower() == k_name.lower():
            for ka in k_aliases:
                aliases.add((ka, "known_alias"))
                
    for alias_str, src in aliases:
        try:
            c.execute("INSERT OR IGNORE INTO performer_aliases (performer_id, alias, source) VALUES (?, ?, ?)",
                      (pid, alias_str, src))
            if c.rowcount > 0:
                inserted += 1
        except Exception:
            pass

conn.commit()
total_aliases = c.execute("SELECT count(*) FROM performer_aliases").fetchone()[0]
print(f"Inserted {inserted} aliases. Total performer_aliases in DB: {total_aliases}")
conn.close()
