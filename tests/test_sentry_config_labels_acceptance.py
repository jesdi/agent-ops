"""Sentry triage ticket 01 (specs/sentry-triage/spec.md, requirements 1, 10
and 18): the per-project `sentry:` block, the `models.reproduce` list and the
three new labels.

Interface this locks: `Project.sentry` is None without a block, else has
`.org` (str) and `.projects` ({sentry slug: repository name}).
"""
import json
import re
from pathlib import Path

import pytest
import yaml
from fastapi.testclient import TestClient

from dispatcher import github, labels, model_settings
from dispatcher.config import (apply_stored_models, load_config, parse_config,
                               policy_for, referenced_providers, routed_providers)
from dispatcher.github import GitHubClient
from dispatcher.models import candidates
from dispatcher.triage_apply import apply
from tests.fake_github import FakeGitHub
from tests.test_multi_project_capacity import two_repository_cfg
from tests.test_triage_apply import INV, FakeRun
from tests.webfakes import HEADERS, FakeSources
from web.app import create_app

NEW_LABELS = ("sentry-source", "reproduced", "not-reproduced")

OPUS_HIGH = "anthropic/claude-opus-5-5@high"
TRIAGE = "anthropic/claude-sonnet-5@medium"


def project(name, repo, github_id, **extra):
    return {"name": name, "board": {"owner": "jesdi", "number": github_id},
            "repositories": [{
                "name": repo, "repo": f"jesdi/{repo}", "github_id": github_id,
                "clone_path": f"/home/agent/repos/{repo}",
                "worktrees_path": f"/home/agent/repos/{repo}.worktrees",
                "gate_cmd": "make gate"}], **extra}


def pe(sentry):
    return project("pe", "portfolio_evaluator", 1, sentry=sentry)


def raw(tmp_path, *projects, **extra):
    return {"state_dir": str(tmp_path / "state"), "capacity": 3,
            "projects": list(projects), **extra}


def block(triage=TRIAGE, **extra):
    stages = {s: ["claude-sonnet-5"] for s in ("spec", "plan", "implement", "review")}
    return {"triage": [triage], "untracked": "standard",
            "tracks": {"standard": {"when": "Everything.", **stages},
                       "security": {"when": "Auth.", **stages}}, **extra}


def reproduce(policy, track="standard", order=tuple):
    return [str(e) for e in candidates(policy, track, "reproduce", order=order)]


# -- sentry block -------------------------------------------------------------

def test_a_project_without_a_sentry_block_reports_no_mapping(tmp_path):
    cfg = parse_config(raw(
        tmp_path,
        project("alpha", "alpha", 2),
        pe({"org": "jesdi", "projects": {"pe-frontend": "portfolio_evaluator"}})))
    alpha, mapped = cfg.projects
    assert alpha.sentry is None
    assert mapped.sentry is not None


def test_a_mapping_to_a_repository_the_project_lacks_is_a_load_error(tmp_path):
    # pe-web exists on the box, under another project: still not pe's.
    bad = raw(tmp_path,
              pe({"org": "jesdi", "projects": {"pe-frontend": "pe-web"}}),
              project("web", "pe-web", 2))
    with pytest.raises(ValueError) as e:
        parse_config(bad)
    assert "pe-web" in str(e.value)
    assert re.search(r"(?<![\w-])pe(?![\w-])", str(e.value))


def test_a_valid_block_exposes_the_org_and_the_slug_map(tmp_path):
    cfg = parse_config(raw(tmp_path, pe(
        {"org": "jesdi", "projects": {"pe-frontend": "portfolio_evaluator"}})))
    sentry = cfg.projects[0].sentry
    assert sentry.org == "jesdi"
    assert dict(sentry.projects) == {"pe-frontend": "portfolio_evaluator"}


MAP = {"pe-frontend": "portfolio_evaluator"}


@pytest.mark.parametrize("sentry, problem", [
    ("jesdi", r"mapping|\bmap\b"),
    (["jesdi"], r"mapping|\bmap\b"),
    ({"org": "jesdi", "projects": MAP, "webhook": "x"}, r"webhook"),
    ({"projects": MAP}, r"\borg\b"),
    ({"org": "Jes Di", "projects": MAP}, r"\borg\b|Jes Di"),
    ({"org": "jesdi/../x", "projects": MAP}, r"\borg\b|jesdi/"),
    ({"org": "jesdi", "projects": {"PE Frontend": "portfolio_evaluator"}}, r"PE Frontend"),
    ({"org": "jesdi", "projects": {"pe?x=1": "portfolio_evaluator"}}, r"pe\?x=1"),
], ids=["string", "list", "unknown-key", "no-org", "org-space", "org-slash",
        "slug-space", "slug-query"])
def test_a_malformed_block_is_a_load_error_naming_the_problem(tmp_path, sentry, problem):
    with pytest.raises(ValueError) as e:
        parse_config(raw(tmp_path, pe(sentry)))
    message = str(e.value)
    assert "sentry" in message.lower()
    assert "unknown keys ['sentry']" not in message
    assert re.search(problem, message), message


def test_two_projects_mapping_one_sentry_project_are_a_load_error(tmp_path):
    def with_slug(name, github_id):
        return project(name, f"{name}-repo", github_id, sentry={
            "org": "jesdi", "projects": {"pe-frontend": f"{name}-repo"}})

    with pytest.raises(ValueError) as e:
        parse_config(raw(tmp_path, with_slug("first", 1), with_slug("second", 2)))
    assert "first" in str(e.value) and "second" in str(e.value)


# -- models.reproduce ---------------------------------------------------------

def test_reproduce_resolves_to_its_own_list_for_any_track(tmp_path):
    models = block(reproduce=["claude-opus-5-5@high"], pinned=["security"])
    policy = parse_config(raw(tmp_path, models=models)).models
    assert reproduce(policy) == [OPUS_HIGH]
    assert reproduce(policy, track="gone") == [OPUS_HIGH]

    # a pinned track doesn't change its order
    two = block(reproduce=["claude-opus-5-5@high", "openai/gpt-sol@high"],
                pinned=["security"])
    policy = parse_config(raw(tmp_path, models=two)).models

    def flipped(entries):
        return tuple(reversed(entries))

    assert (reproduce(policy, "security", flipped)
            == reproduce(policy, "standard", flipped)
            == ["openai/gpt-sol@high", OPUS_HIGH])


def test_a_provider_only_reproduce_uses_is_polled_and_ordered(tmp_path):
    models = block(reproduce=["openai/gpt-sol@high"])
    cfg = parse_config(raw(tmp_path, project("alpha", "alpha", 1), models=models))
    assert "openai" in referenced_providers(cfg)
    assert "openai" in routed_providers(cfg)


def stored(cfg, models):
    """`cfg` with a saved console override in force."""
    state = Path(cfg.state_dir)
    state.mkdir(parents=True, exist_ok=True)
    (state / model_settings.FILE).write_text(json.dumps({"models": models}))
    applied = apply_stored_models(cfg)
    assert applied.models_origin.source == "console", applied.models_origin.error
    return applied


def test_a_policy_without_reproduce_uses_its_own_triage_list(tmp_path):
    own = "anthropic/claude-haiku-5@low"
    theirs = "anthropic/claude-opus-5@low"
    cfg = parse_config(raw(
        tmp_path,
        project("alpha", "alpha", 1, models=block(triage=own)),
        project("beta", "beta", 2,
                models=block(triage=own, reproduce=["claude-opus-5-5@high"])),
        models=block()))
    alpha, beta = cfg.repositories

    assert reproduce(cfg.models) == [TRIAGE]                     # targets.yaml
    assert reproduce(policy_for(cfg, alpha)) == [own]            # project block
    assert reproduce(policy_for(cfg, beta)) == [OPUS_HIGH]
    assert reproduce(stored(cfg, block(triage=theirs)).models) == [theirs]  # console


def test_saving_the_model_settings_keeps_the_reproduce_list(tmp_path):
    path = tmp_path / "targets.yaml"
    path.write_text(yaml.safe_dump(raw(
        tmp_path, project("alpha", "alpha", 1),
        models=block(reproduce=["claude-opus-5-5@high"]))))
    cfg = load_config(path)
    client = TestClient(create_app(cfg, FakeSources()))

    # What the Settings page does: read the view, send its block back.
    view = client.get("/api/settings/models", headers=HEADERS).json()
    r = client.put("/api/settings/models", headers=HEADERS,
                   json={"revision": view["revision"], "models": view["models"]})
    assert r.status_code == 200, r.text

    applied = apply_stored_models(load_config(path))
    assert applied.models_origin.source == "console", applied.models_origin.error
    assert reproduce(applied.models) == [OPUS_HIGH]


# -- labels -------------------------------------------------------------------

def test_a_repository_missing_the_new_labels_gets_them_on_reconcile(tmp_path, monkeypatch):
    fake = FakeGitHub()
    fake.board("jesdi", 1)
    monkeypatch.setattr(github, "_run",
                        lambda args, cwd=None, env=None: fake(args, cwd, env))
    repositories = two_repository_cfg(tmp_path).repositories[:1]
    repo = repositories[0].repo
    # An already reconciled repository from before this change: everything else.
    fake.labels[repo] = {name: (color, text)
                         for name, color, text in labels.wanted({"standard"})
                         if name not in NEW_LABELS}

    assert set(NEW_LABELS) <= {name for name, _, _ in labels.wanted({"standard"})}
    GitHubClient().reconcile_board(repositories, {"standard"})
    assert set(NEW_LABELS) <= set(fake.labels[repo])


@pytest.mark.parametrize("key", ["add_labels", "remove_labels"])
@pytest.mark.parametrize("label", NEW_LABELS)
def test_triage_may_not_add_or_remove_the_new_labels(label, key):
    run = FakeRun()
    # The repository has the labels, so they are in the live inventory.
    result = apply("o/r", {"issues": [{"number": 7, key: [label]}]},
                   INV | set(NEW_LABELS), run=run)
    assert result.rejected and result.labeled == 0
    assert not [c for c in run.calls if label in c]
