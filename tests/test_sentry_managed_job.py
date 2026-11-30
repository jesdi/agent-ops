"""Edges of the `sentry` job the acceptance tests leave out."""
import subprocess

import pytest

from dispatcher import herdr, jobs, sentry_intake, triage
from tests.test_box_status_acceptance import BLOCKED, Box, row, verdict
from tests.test_sentry_managed_job_acceptance import CONFIG_PATH, Herdr, box_config
from web import box_status
from web.sources import Sources


@pytest.mark.parametrize("env", [
    {"AGENT_OPS_STATE_DIR": "/state",
     "AGENT_OPS_COMMAND_WRAPPER": "/infra/with-claude-token.sh",
     "AGENT_OPS_SESSION_IMAGE": "registry/sessions:7"},
    {},
], ids=["set", "unset"])
def test_the_tab_gets_the_wrapper_and_image_the_session_starts_with(
        tmp_path, monkeypatch, env):
    for name in sentry_intake.LAUNCH_ENV_VARS:
        monkeypatch.delenv(name, raising=False)
    for name, value in {**env, "TELEGRAM_BOT_TOKEN": "secret"}.items():
        monkeypatch.setenv(name, value)
    c = box_config(tmp_path)
    server = Herdr(monkeypatch)
    sentry_intake.enqueue(c.state_dir)
    assert sentry_intake.tick(c, None, lambda model: True, CONFIG_PATH, free=1) == 1

    (create,) = [call for call in server.calls if call[:2] == ["tab", "create"]]
    assert [create[i + 1] for i, word in enumerate(create) if word == "--env"] == [
        f"{name}={value}" for name, value in env.items()]


def test_a_failed_launch_keeps_the_request_and_holds_no_unit(tmp_path, monkeypatch):
    c = box_config(tmp_path)
    monkeypatch.setattr(herdr, "_run", lambda args: subprocess.CompletedProcess(args, 1, "", ""))
    sentry_intake.enqueue(c.state_dir)
    assert sentry_intake.tick(c, None, lambda model: True, CONFIG_PATH, free=1) == 0
    assert sentry_intake.REQUEST.pending(c.state_dir)
    assert jobs.held(c.state_dir, False) == jobs.Held(triage=False, intake=False)


def test_every_view_counts_a_launch_that_has_not_taken_the_lock(tmp_path, monkeypatch):
    marker = tmp_path / sentry_intake.LAUNCHED
    marker.parent.mkdir()
    marker.touch()
    monkeypatch.setattr(herdr, "_run", lambda args: subprocess.CompletedProcess(args, 1, "", ""))
    assert jobs.held(tmp_path, True).units == 2
    assert jobs.held(tmp_path, False, intake_tab=lambda: False).units == 1
    assert Sources(str(tmp_path), None, None).intake_running() == 1
    assert box_status._held(tmp_path, set()) == 1


def test_pauses_name_each_job_claims_wait_for(tmp_path):
    def found(triage_running):
        return [(p.job, p.request) for p in jobs.pauses(tmp_path, triage_running)]

    assert found(False) == []
    assert found(True) == [("triage", "")]
    triage.REQUEST.write(tmp_path)
    sentry_intake.REQUEST.write(tmp_path)
    both = [("triage", "triage-request.json"), ("sentry", "sentry-request.json")]
    assert found(False) == found(True) == both
    assert all(p.requested_at for p in jobs.pauses(tmp_path, False))


def test_status_names_an_unreadable_request_and_a_live_triage_tab(tmp_path, monkeypatch):
    box = Box(tmp_path, monkeypatch)
    (box.state / "sentry-request.json").write_text("{not json")
    text = box.report()[1]
    assert verdict(text) == BLOCKED + "claims-paused (sentry-request.json, unreadable)"
    assert row(text, "holds").endswith("sentry request (unreadable)")

    box.tabs.add("triage")
    assert "triage tab live, sentry-request.json" in verdict(box.report()[1])
