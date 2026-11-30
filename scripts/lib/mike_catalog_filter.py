"""Mike Adriano dedicated studio and series filters.

Defines the exact whitelist of dedicated studios and Evil Angel sub-series
directed by or featuring Mike Adriano.
"""
from __future__ import annotations

import re

# 8 核心独立厂牌 (2026-11-16 按用户要求加入 DirtyAuditions；其公开 cast 字段不标 Mike)
MIKE_DEDICATED_STUDIOS = {
    "trueanal",
    "analonly",
    "allanal",
    "nympho",
    "swallowed",
    "pervcity",
    "julesjordan",
    "dirtyauditions",
}

# Evil Angel 中 Mike Adriano 96+ 个专属招牌系列全量白名单
MIKE_EA_DEDICATED_SERIES = {
    "all day anal",
    "all things anal",
    "american cocksucking sluts",
    "anal ambitions",
    "anal appetite",
    "anal asses",
    "anal booty cuties",
    "anal casting calls",
    "anal dream team",
    "anal encores",
    "anal experts",
    "anal frenzy",
    "anal gaping sluts",
    "anal honeys",
    "anal hotties",
    "anal inferno",
    "anal insights",
    "anal intensity",
    "anal interviews",
    "anal intrusion",
    "anal lessons",
    "anal motherfucker",
    "anal overdose",
    "anal perverts",
    "anal play threesomes",
    "anal pornsluts",
    "anal skills",
    "anal spinners",
    "anal starlets",
    "anal super powers",
    "anal supersluts",
    "anal sweetness",
    "anally drilled",
    "anally greedy",
    "anally talented",
    "ass fucking sessions",
    "assfucked sluts pov",
    "asshole auditions",
    "asshole invasion",
    "asshole therapy",
    "asshole training",
    "backdoor baddies",
    "bangin' assholes",
    "banging beauties",
    "banging cuties",
    "big anal booties",
    "black anal addiction",
    "black anal beauties",
    "busty anal beauties",
    "butthole adventures",
    "buttsex nymphos",
    "buttsluts",
    "california anal girls pov plus",
    "craving anal",
    "deep anal action",
    "deep in that ass",
    "drill her ass",
    "drillin' hotties",
    "enter her exit",
    "filthy anal girls pov",
    "fresh young pussies",
    "full anal service",
    "full anal treatment",
    "good with her ass",
    "hard anal love",
    "hot anal auditions",
    "hungry assholes",
    "in the booty",
    "inside her ass",
    "mike adriano",
    "nasty anal tryouts",
    "oral overdose",
    "ready for anal",
    "rectal feeding",
    "rectal fuckfest",
    "rectal romance",
    "rectal workout",
    "sloppy cocksuckers",
    "slurpy throatsluts",
    "slut auditions",
    "straight up anal",
    "supreme booty",
    "tattooed anal sluts",
    "teen slut tryouts",
    "the spit and the speculum",
    "throat training",
    "tight anal sluts",
    "tight n' ready",
    "too much anal",
    "top notch anal",
    "top notch pussies",
    "triple bjs",
    "true anal",
    "unlimited anal",
    "up her asshole",
    "young tight sluts",
}

# 杂集或他人系列排除白名单（除非文本显式提及 Mike Adriano，否则不按系列整包认领）
MIKE_EA_EXCLUDED_SERIES = {
    "rocco's psycho teens",
    "rocco siffredi hard academy",
    "compilations",
    "ea shorts",
}

# Evil Angel 中 Mike Adriano 专属系列或高频作品关键字
MIKE_EA_SERIES_KEYWORDS = [
    "meat holes",
    "wet food",
    "gag factor",
    "slutty and slurpy",
    "slurpy",
    "ass worship",
    "blowjob fridays",
    "pov junkie",
    "my dad's hot girlfriend",
    "my dads hot girlfriend",
    "american cocksucking sluts",
    "slurpy throatsluts",
    "filthy anal girls pov",
    "anal pornsluts",
    "anal overdose",
    "tattooed anal sluts",
    "anal casting calls",
    "nasty anal tryouts",
    "femdom ass worship",
]

def is_mike_scene(
    studio_id: str,
    series: str | None = None,
    title: str | None = None,
    actors: str | None = None,
    movie_title: str | None = None,
    description: str | None = None,
) -> bool:
    """Determine whether a catalog scene belongs to Mike Adriano ecosystem."""
    st = (studio_id or "").lower().strip()
    if st in MIKE_DEDICATED_STUDIOS:
        return True
    
    if st == "evilangel":
        s_lower = (series or "").lower().strip()
        t_lower = (title or "").lower().strip()
        m_lower = (movie_title or "").lower().strip()
        a_lower = (actors or "").lower().strip()
        d_lower = (description or "").lower().strip()
        
        # 1. 专属系列白名单命中 (且非杂集排除项)
        if s_lower and s_lower in MIKE_EA_DEDICATED_SERIES and s_lower not in MIKE_EA_EXCLUDED_SERIES:
            return True
            
        # 2. 文本任意字段包含 adriano (兼容导演、演员、简介标注)
        for text in (s_lower, t_lower, m_lower, a_lower, d_lower):
            if "adriano" in text:
                return True
                
        # 3. 经典关键字匹配
        for kw in MIKE_EA_SERIES_KEYWORDS:
            if kw in s_lower or kw in t_lower or kw in m_lower:
                return True
                
    return False

def get_mike_scene_priority(
    studio_id: str,
    series: str | None = None,
    title: str | None = None,
    actors: str | None = None,
    movie_title: str | None = None,
    description: str | None = None,
) -> float:
    """Return priority multiplier for ranking candidates (1.0 = normal, 2.5 = dedicated Mike, 0.1 = non-Mike Evil Angel)."""
    st = (studio_id or "").lower().strip()
    if st in MIKE_DEDICATED_STUDIOS:
        return 2.5
    if st == "evilangel":
        if is_mike_scene(st, series, title, actors, movie_title, description):
            return 2.2
        return 0.1  # 非 Mike 的 Evil Angel 场景降权
    return 0.05
