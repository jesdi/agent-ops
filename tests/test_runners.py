"""What the headless runners share (dispatcher/runners.py)."""
import json
import subprocess
from datetime import datetime, timedelta, timezone

import pytest

from dispatcher import runners

REQUEST = runners.Request("x-request.json")


def test_a_request_is_pending_from_its_write_to_its_clear(tmp_path):
    assert not REQUEST.pending(tmp_path) and REQUEST.requested_at(tmp_path) is None
    REQUEST.write(tmp_path)
    assert REQUEST.pending(tmp_path) and not REQUEST.expired(tmp_path)
    REQUEST.clear(tmp_path)
    REQUEST.clear(tmp_path)    # nothing to clear: no raise
    assert not REQUEST.pending(tmp_path)


@pytest.mark.parametrize("minutes, expired", [(119, False), (121, True)])
def test_a_request_expires_after_two_hours(tmp_path, minutes, expired):
    at = datetime.now(timezone.utc) - timedelta(minutes=minutes)
    (tmp_path / REQUEST.file).write_text(json.dumps({"requested_at": at.isoformat()}))
    assert REQUEST.expired(tmp_path) is expired


@pytest.mark.parametrize("text", [
    "", "{not json", "[]", "{}", '{"requested_at": 5}', '{"requested_at": "x"}',
    '{"requested_at": "2099-01-01T00:00:00"}'])
def test_an_unreadable_request_is_pending_and_expired(tmp_path, text):
    (tmp_path / REQUEST.file).write_text(text)
    assert REQUEST.pending(tmp_path) and REQUEST.expired(tmp_path)
    assert REQUEST.requested_at(tmp_path) is None


@pytest.mark.parametrize("kill_fails", [False, True])
def test_a_container_past_its_limit_is_killed_and_the_timeout_raised(kill_fails):
    calls = []

    def run(argv, **kw):
        calls.append((argv, kw["timeout"]))
        if argv[:2] != ["podman", "kill"]:
            raise subprocess.TimeoutExpired(argv, kw["timeout"])
        if kill_fails:
            raise OSError("no podman")

    with pytest.raises(subprocess.TimeoutExpired):
        runners.run_container(run, "box", ["podman", "run"], timeout=5)
    assert calls == [(["podman", "run"], 5), (["podman", "kill", "box"], 60)]
