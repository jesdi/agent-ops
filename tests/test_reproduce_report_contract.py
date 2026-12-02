"""Following the `reproduce` prompt's own report examples gives an accepted report (ticket 06).

The examples are read from the prompt the session was launched with, not restated here."""
import json
import re

import pytest

from tests.reproduce_outcome_box import ISSUE, STEPS, box

DONE = re.compile(r'`(\{"stage": "reproduce", "status": "done"[^`]*\})`')


def done_examples(b):
    [launch] = [x for x in b.sessions.of(ISSUE) if x["stage"] == "reproduce"]
    return [json.loads(m) for m in DONE.findall(launch["prompt"])]


def test_the_prompt_names_the_comment_file_and_one_done_example_per_outcome(
        tmp_path, monkeypatch):
    b = box(tmp_path, monkeypatch)
    [launch] = b.sessions.of(ISSUE)
    assert ".agent/reproduction.md" in launch["prompt"]
    assert sorted(x["outcome"] for x in done_examples(b)) == ["not-reproduced", "reproduced"]


@pytest.mark.parametrize("outcome", ["reproduced", "not-reproduced"])
def test_a_report_written_as_the_prompt_shows_is_accepted(tmp_path, monkeypatch, outcome):
    b = box(tmp_path, monkeypatch)
    [doc] = [x for x in done_examples(b) if x["outcome"] == outcome]
    b.stage_json(**doc)
    (b.wt / ".agent" / "reproduction.md").write_text(STEPS)
    b.sessions.alive_set.clear()
    b.run()
    assert outcome in b.labels()
    assert [i for i, body in b.gh.comments if i == ISSUE and "STEP-ONE" in body] == [ISSUE]
