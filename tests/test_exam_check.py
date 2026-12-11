"""Checking a choice answer as it is picked, the streak it keeps, and the stars and XP of a graded
attempt, through `POST .../check`, `POST .../answers`, `exams.work` and the GET, on top of
test_exam_question_bypass.py.

Interface under test:
    POST /api/exam/{owner}/{name}/{pr}/check  {"attempt", "head_sha", "question", "answer": int}
        200 with the exam as the GET reads it: the question's answer is locked in the attempt and
        marked from its key. A repeat of the same answer changes nothing. 409 for any but the open
        current attempt of that head, the bypassed question, or another answer to a locked one;
        422 for a question the exam lacks, a text question, or an answer that is not an option.
    GET .../ each question has `checked`: None, or {"answer", "correct", "correct_answer",
        "explanation", "hunk"}; a checked question takes no tip (`tips_left` None) and no bypass.
        `stats` is {"streak", "best", "xp"}; each result has `stars` and `xp`.
    POST .../answers: a locked answer is the answer, whatever the request says.
"""
import json
from pathlib import Path

import pytest

from dispatcher import exam_stats, exam_threads, exams
from dispatcher.exam_threads import QuestionAsk
from tests.test_exam_generation import GET, HEADERS, REPO
from tests.test_exam_grading import answers_for, graded_once, opened, result_of, submit
from tests.test_exam_question_bypass import box_for, bypass, payload

CHECK = f"{GET}/check"
RIGHT, WRONG = 1, 0   # the fixture key's answer to every choice question is option 1


def check(box, body, question, answer, **override):
    return box.client.post(CHECK, headers=HEADERS, json={**payload(body, question), "answer": answer, **override})


def question(view, qid):
    return next(q for q in view["exam"]["questions"] if q["id"] == qid)


@pytest.fixture
def box(tmp_path, monkeypatch):
    return box_for(tmp_path, monkeypatch)


def test_a_right_answer_is_locked_marked_and_shows_the_key(box):
    body = opened(box)
    assert question(body, "q1")["checked"] is None
    r = check(box, body, "q1", RIGHT)
    assert r.status_code == 200 and r.json() == box.read().json()
    q1 = question(r.json(), "q1")
    assert q1["checked"] == {"answer": RIGHT, "correct": True, "correct_answer": RIGHT,
                             "explanation": "EXPL-q1", "hunk": "HUNK-q1"}
    assert q1["tips_left"] is None and question(r.json(), "q2")["tips_left"] == 3
    assert r.json()["stats"] == {"streak": 1, "best": 1, "xp": 0}


def test_a_wrong_answer_ends_the_streak_but_keeps_the_best(box):
    body = opened(box)
    check(box, body, "q1", RIGHT)
    check(box, body, "q2", RIGHT)
    view = check(box, body, "q3", WRONG).json()
    assert question(view, "q3")["checked"]["correct"] is False
    assert question(view, "q3")["checked"]["correct_answer"] == RIGHT
    assert view["stats"] == {"streak": 0, "best": 2, "xp": 0}


def test_the_same_answer_again_counts_once_and_another_is_refused(box):
    body = opened(box)
    check(box, body, "q1", RIGHT)
    again = check(box, body, "q1", RIGHT)
    assert again.status_code == 200 and again.json()["stats"]["streak"] == 1
    assert check(box, body, "q1", WRONG).status_code == 409
    assert question(box.read().json(), "q1")["checked"]["answer"] == RIGHT


@pytest.mark.parametrize("qid, answer", [("q4", 0), ("q9", 0), ("q1", 2), ("q1", -1)])
def test_a_text_question_an_unknown_one_or_no_option_is_422(box, qid, answer):
    body = opened(box)
    assert check(box, body, qid, answer).status_code == 422
    assert box.read().json()["stats"] == {"streak": 0, "best": 0, "xp": 0}


def test_a_stale_attempt_another_head_or_a_submitted_attempt_is_409(box):
    body = opened(box)
    assert check(box, body, "q1", RIGHT, attempt=body["attempt"] + 1).status_code == 409
    assert check(box, body, "q1", RIGHT, head_sha="def456").status_code == 409
    assert submit(box, body).status_code == 202
    assert check(box, body, "q1", RIGHT).status_code == 409


def test_a_bypassed_question_cannot_be_checked_nor_a_checked_one_bypassed(box):
    body = opened(box)
    assert bypass(box, body, "q2").status_code == 200
    assert check(box, body, "q2", RIGHT).status_code == 409
    check(box, body, "q1", WRONG)
    assert bypass(box, body, "q1").status_code == 409


def test_a_locked_answer_is_the_answer_at_submit(box):
    body = opened(box)
    check(box, body, "q1", WRONG)
    final = graded_once(box, body, answers=answers_for(body))   # the draft says RIGHT
    [q1] = [q for q in result_of(final, body["attempt"])["questions"] if q["id"] == "q1"]
    assert q1["points"] == 0
    [grading] = box.session.graded()   # the text questions are graded as before
    assert sorted(json.loads(grading["files"]["answers"])) == ["q4", "q5", "q6"]


def test_a_checked_question_takes_no_tip(box):
    body = opened(box)
    check(box, body, "q1", RIGHT)
    with pytest.raises(exams.Refused) as refused:
        exams.prepare_turn(box.cfg.state_dir, REPO, 240,
                           QuestionAsk(body["attempt"], body["head_sha"], "tip", "q1", ""))
    assert refused.value.refusal == exams.Refusal.CONFLICT
    exams.prepare_turn(box.cfg.state_dir, REPO, 240,
                       QuestionAsk(body["attempt"], body["head_sha"], "question", "q1", "why?"))


def test_a_graded_attempt_earns_its_stars_and_xp_once(box):
    body = opened(box)
    final = graded_once(box, body)   # 6 / 6, no help
    res = result_of(final, body["attempt"])
    assert (res["stars"], res["xp"]) == (3, 60)
    assert final["stats"]["xp"] == 60
    box.work()
    box.request()
    box.work()
    assert box.read().json()["stats"]["xp"] == 60


def test_the_stats_live_outside_every_exam(box):
    opened(box)
    check(box, box.read().json(), "q1", RIGHT)
    state = Path(box.cfg.state_dir)
    assert json.loads((state / "exams" / "stats.json").read_text())["streak"] == 1
    assert [e["pr"] for e in exams.listing(state)] == [240]


def result(points, passed):
    """A scored attempt with one question per entry of `points`; None marks a bypassed one."""
    qs = [{"id": f"q{i}", "help": "bypassed"} if p is None else {"id": f"q{i}", "points": p}
          for i, p in enumerate(points)]
    counted = [p for p in points if p is not None]
    return {"passed": passed, "score": sum(counted), "max": len(counted), "questions": qs}


@pytest.mark.parametrize("res, stars, xp", [
    (result([1] * 6, True), 3, 60),
    (result([1] * 5 + [0], True), 2, 50),
    (result([1] * 4 + [0] * 2, True), 1, 40),
    (result([1, 1, 0, 0, 0], False), 0, 20),
    (result([1, 0.5, 0.5, 0], False), 0, 10),   # a partial earns no XP
    (result([1, 1, None], True), 3, 20),         # a bypassed question earns none
    (result([0, 0], False), 0, 0),
])
def test_xp_is_earned_only_by_a_question_answered_right(res, stars, xp):
    assert exam_stats.reward(res) == {"stars": stars, "xp": xp}


def test_an_award_counts_once_per_key(tmp_path):
    exam_stats.award(tmp_path, "a#1@x/1", 30)
    exam_stats.award(tmp_path, "a#1@x/1", 30)
    exam_stats.award(tmp_path, "a#1@x/2", 5)
    assert exam_stats.served(tmp_path) == {"streak": 0, "best": 0, "xp": 35}
