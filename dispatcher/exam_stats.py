"""The operator's exam stats, `<state_dir>/exams/stats.json`: the streak of right checked answers
across exams, the best streak, and lifetime XP. It sits beside the per-exam directories, which are
deleted when an exam ends, and outside their `*/*/*/state.json` glob. Callers hold the exams lock.

The reward of a graded attempt, in this one place:
- stars: 0 unless passed; then 3 at 100%, 2 at 80% or more, else 1.
- XP: 10 per point scored, plus 10 for a pass that took no tip (chat and bypass keep the bonus)."""
from __future__ import annotations

import json
from pathlib import Path

from dispatcher.state import write_json_atomic

XP_PER_POINT = 10
UNAIDED_BONUS = 10   # a pass with no tip
KEPT_AWARDS = 500   # ponytail: the newest award keys only; a retry comes long before 500 later grades


def _path(state_dir) -> Path:
    return Path(state_dir) / "exams" / "stats.json"


def _load(state_dir) -> dict:
    try:
        return json.loads(_path(state_dir).read_text())
    except FileNotFoundError:
        return {"streak": 0, "best": 0, "xp": 0, "awarded": []}


def served(state_dir) -> dict:
    """The stats as the page shows them."""
    stats = _load(state_dir)
    return {k: stats[k] for k in ("streak", "best", "xp")}


def checked(state_dir, correct: bool) -> None:
    """Count one newly checked answer in the streak: a right one extends it, a wrong one ends it."""
    stats = _load(state_dir)
    stats["streak"] = stats["streak"] + 1 if correct else 0
    stats["best"] = max(stats["best"], stats["streak"])
    write_json_atomic(_path(state_dir), stats)


def award(state_dir, key: str, xp: int) -> None:
    """Add a graded attempt's XP to the lifetime XP once: `key` names the attempt, and a repeat adds nothing."""
    stats = _load(state_dir)
    if key in stats["awarded"]:
        return
    stats.update(xp=stats["xp"] + xp, awarded=[*stats["awarded"], key][-KEPT_AWARDS:])
    write_json_atomic(_path(state_dir), stats)


def stars(result: dict) -> int:
    if not result["passed"]:
        return 0
    ratio = result["score"] / result["max"] if result["max"] else 0
    return 3 if ratio >= 1 else 2 if ratio >= 0.8 else 1


def reward(result: dict, tipped: bool) -> dict:
    """The stars and XP a scored attempt earns; `tipped` when it took a tip."""
    bonus = UNAIDED_BONUS if result["passed"] and not tipped else 0
    return {"stars": stars(result), "xp": round(result["score"] * XP_PER_POINT) + bonus}
