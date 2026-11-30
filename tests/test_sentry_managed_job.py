"""Edges of the `sentry` job the acceptance tests leave out."""
import pytest

from dispatcher import sentry_intake
from tests.test_sentry_managed_job_acceptance import CONFIG_PATH, Herdr, box_config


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
