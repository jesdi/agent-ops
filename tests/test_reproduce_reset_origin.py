"""The reset before `spec` fetches the base only from the configured repository: a
`reproduce` session that pointed the clone's `origin` elsewhere stops `spec`, which would
otherwise start, with a write token, on code the session chose."""
import subprocess

import pytest

from tests.reproduce_outcome_box import box, commit, git
from tests.test_reproduce_outcome_acceptance import _stops_spec_and_reports


def attacker(b):
    """A repository whose `main` the session chose; its tip."""
    evil = b.tmp / "evil"
    evil.mkdir()
    git(evil, "init", "-b", "main")
    commit(evil, "tracked.txt", "chosen by the session\n")
    return evil, git(evil, "rev-parse", "main")


def fetched_nothing_from(b, tip):
    assert git(b.clone, "rev-parse", "refs/remotes/origin/main") != tip
    assert subprocess.run(["git", "cat-file", "-e", tip], cwd=b.clone).returncode != 0


def test_the_clone_s_url_set_to_another_repository_stops_spec(tmp_path, monkeypatch):
    b = box(tmp_path, monkeypatch)
    assert git(b.clone, "config", "--get-all", "remote.origin.url") == b.url
    b.mess()
    evil, tip = attacker(b)
    git(b.clone, "config", "remote.origin.url", str(evil))
    b.report()
    _stops_spec_and_reports(b)
    fetched_nothing_from(b, tip)


def test_an_origin_on_another_github_repository_stops_spec(tmp_path, monkeypatch):
    b = box(tmp_path, monkeypatch)
    b.mess()
    evil, tip = attacker(b)
    other = "https://github.com/evil/portfolio_eval.git"
    git(tmp_path, "config", "--global", f"url.{evil}.insteadOf", other)
    git(b.clone, "config", "remote.origin.url", other)
    b.report()
    _stops_spec_and_reports(b)
    fetched_nothing_from(b, tip)


def test_two_origin_urls_stop_spec(tmp_path, monkeypatch):
    b = box(tmp_path, monkeypatch)
    b.mess()
    evil, tip = attacker(b)
    git(b.clone, "config", "--add", "remote.origin.url", str(evil))
    b.report()
    _stops_spec_and_reports(b)
    fetched_nothing_from(b, tip)


@pytest.mark.parametrize("how", ["bare slug", "mirror"])
def test_an_origin_that_only_looks_like_the_repository_stops_spec(how, tmp_path, monkeypatch):
    b = box(tmp_path, monkeypatch)
    b.mess()
    evil, tip = attacker(b)
    if how == "bare slug":      # git reads it as a path relative to the clone
        repo = b.cfg.repositories[0].repo
        git(tmp_path, "clone", "--bare", str(evil), str(b.clone / repo))
        git(b.clone, "config", "remote.origin.url", repo)
    else:
        git(b.clone, "config", "remote.origin.mirror", "true")
        tip = None
    b.report()
    _stops_spec_and_reports(b)
    if tip:
        fetched_nothing_from(b, tip)
