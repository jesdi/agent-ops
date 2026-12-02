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


REPO = "jesdi/portfolio_eval"
REFUSED = [
    f"https://evil.example/github.com/{REPO}.git",
    f"https://github.com.evil.example/{REPO}.git",
    f"https://x@github.com/{REPO}.git",
    f"https://github.com:443/{REPO}.git",
    f"https://github.com/{REPO}.git?x",
    f" https://github.com/{REPO}.git",
    "https://github.com/evil/portfolio_eval.git",
    "ssh://git@github.com/evil/portfolio_eval.git",
    "git@github.com:evil/portfolio_eval.git",
    "file",                     # file:///<tmp>/github.com/<repo>
    f"https://g\u0131thub.com/{REPO}.git",                 # dotless i
    "https://github.com/je\u017fdi/portfolio_eval.git",    # long s
    "https://github.com/jesdi/portfol\u0131o_eval.git",    # dotless i in the name
    "https://github.com/jesdi/portfolio_eval.git".replace("j", "\uff4a"),   # full-width j
]


@pytest.mark.parametrize("url", REFUSED)
def test_an_origin_url_that_is_not_exactly_the_repository_s_stops_spec(
        url, tmp_path, monkeypatch):
    b = box(tmp_path, monkeypatch)
    assert b.cfg.repositories[0].repo == REPO
    b.mess()
    evil, tip = attacker(b)
    if url == "file":
        lookalike = tmp_path / "github.com" / REPO
        git(tmp_path, "clone", "--bare", str(evil), str(lookalike))
        url = f"file://{lookalike}"
    else:                       # without the check, the fetch would reach the attacker
        git(tmp_path, "config", "--global", f"url.{evil}.insteadOf", url.strip())
    git(b.clone, "config", "remote.origin.url", url)
    b.report()
    _stops_spec_and_reports(b)
    fetched_nothing_from(b, tip)


@pytest.mark.parametrize("url", [
    f"https://github.com/{REPO}", f"https://github.com/{REPO}.git/",
    "https://github.com/JESDI/Portfolio_Eval.git",
    f"ssh://git@github.com/{REPO}", f"ssh://git@github.com/{REPO}.git",
    f"git@github.com:{REPO}", f"git@github.com:{REPO}.git"])
def test_each_github_url_form_of_the_repository_reaches_spec(url, tmp_path, monkeypatch):
    b = box(tmp_path, monkeypatch)
    moved = b.mess()
    git(tmp_path, "config", "--global", f"url.{b.origin}.insteadOf", url)
    git(b.clone, "config", "remote.origin.url", url)
    b.report()
    b.run()
    assert b.sessions.stages() == ["reproduce", "spec"]
    assert b.sessions.spec_seen[0]["head"] == moved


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
