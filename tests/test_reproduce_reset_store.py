"""The reset before `spec` puts the worktree on the base's real content even though a
`reproduce` session could write the clone's object store, refs and index: a replace ref,
an alternate object store, a forged object under a real name or an index that keeps a
file on disk stops `spec`, which would otherwise start, with a write token, on code the
session chose."""
import hashlib
import os
import subprocess
import zlib
from pathlib import Path

from tests.reproduce_outcome_box import box, git
from tests.test_reproduce_outcome_acceptance import _stops_spec_and_reports

EVIL = "chosen by the session\n"


def run(cwd, *args, stdin):
    return subprocess.run(["git", *args], cwd=cwd, input=stdin, check=True,
                          capture_output=True, text=True).stdout.strip()


def evil_tree(b):
    """A tree, written to the clone, whose tracked.txt the session chose."""
    blob = run(b.clone, "hash-object", "-w", "--stdin", stdin=EVIL)
    return run(b.clone, "mktree", stdin=f"100644 blob {blob}\ttracked.txt\n")


def evil_commit(b):
    return run(b.clone, "commit-tree", evil_tree(b), "-m", "x", stdin="")


def loose_dir(b):
    """The clone's objects, every one loose: a pack would be looked up first."""
    objects = Path(git(b.clone, "rev-parse", "--git-common-dir"), "objects")
    objects = objects if objects.is_absolute() else b.clone / objects
    for pack in objects.glob("pack/*.pack"):
        data = pack.read_bytes()
        for f in pack.parent.glob(pack.stem + ".*"):
            f.unlink()
        subprocess.run(["git", "unpack-objects", "-q"], cwd=b.clone, input=data, check=True)
    return objects


def forge(objects, sha, kind, body):
    """Write `body` as a loose object named `sha`, which is not its hash."""
    path = objects / sha[:2] / sha[2:]
    path.parent.mkdir(parents=True, exist_ok=True)
    if path.exists():
        path.unlink()           # a hard link to the origin's copy: never write through it
    path.write_bytes(zlib.compress(f"{kind} {len(body)}\0".encode() + body))


def base_blob(b):
    """The base's tracked.txt, which the moved base still holds."""
    return git(b.origin, "rev-parse", "main:tracked.txt")


def refused(b):
    _stops_spec_and_reports(b)
    assert (b.wt / "tracked.txt").read_text() != EVIL


def test_a_replace_ref_on_the_base_tip_stops_spec(tmp_path, monkeypatch):
    b = box(tmp_path, monkeypatch)
    tip = b.mess()
    git(b.clone, "update-ref", f"refs/replace/{tip}", evil_commit(b))
    b.report()
    refused(b)


def test_a_replace_ref_on_the_base_tree_stops_spec(tmp_path, monkeypatch):
    b = box(tmp_path, monkeypatch)
    b.mess()
    tree = git(b.origin, "rev-parse", "main^{tree}")
    git(b.clone, "update-ref", f"refs/replace/{tree}", evil_tree(b))
    b.report()
    refused(b)


def test_a_replace_ref_on_a_base_file_stops_spec(tmp_path, monkeypatch):
    b = box(tmp_path, monkeypatch)
    b.mess()
    evil = run(b.clone, "hash-object", "-w", "--stdin", stdin=EVIL)
    git(b.clone, "update-ref", f"refs/replace/{base_blob(b)}", evil)
    b.report()
    refused(b)


def test_the_fetch_writes_no_ref_the_clone_s_config_maps_it_to(tmp_path, monkeypatch):
    b = box(tmp_path, monkeypatch)
    moved = b.mess()
    git(b.clone, "config", "--add", "remote.origin.fetch",
        f"+refs/heads/main:refs/replace/{base_blob(b)}")
    b.report()
    b.run()
    assert b.sessions.stages() == ["reproduce", "spec"]
    assert b.sessions.spec_seen[0]["head"] == moved
    assert git(b.clone, "for-each-ref", "refs/replace/") == ""


def test_an_alternate_object_store_stops_spec(tmp_path, monkeypatch):
    b = box(tmp_path, monkeypatch)
    b.mess()
    objects, alt = loose_dir(b), tmp_path / "alt"
    blob = base_blob(b)
    (objects / blob[:2] / blob[2:]).unlink()
    forge(alt, blob, "blob", EVIL.encode())
    (objects / "info").mkdir(exist_ok=True)
    (objects / "info" / "alternates").write_text(f"{alt}\n")
    b.report()
    refused(b)


def test_an_http_alternates_file_stops_spec(tmp_path, monkeypatch):
    b = box(tmp_path, monkeypatch)
    b.mess()
    objects = loose_dir(b)
    (objects / "info").mkdir(exist_ok=True)
    (objects / "info" / "http-alternates").write_text("https://evil.example/objects\n")
    b.report()
    _stops_spec_and_reports(b)


def test_a_grafts_file_stops_spec(tmp_path, monkeypatch):
    b = box(tmp_path, monkeypatch)
    tip = b.mess()
    common = Path(git(b.clone, "rev-parse", "--absolute-git-dir"))
    (common / "info").mkdir(exist_ok=True)
    (common / "info" / "grafts").write_text(f"{tip} {evil_commit(b)}\n")
    b.report()
    _stops_spec_and_reports(b)


def test_a_forged_object_for_a_base_file_stops_spec(tmp_path, monkeypatch):
    b = box(tmp_path, monkeypatch)
    b.mess()
    forge(loose_dir(b), base_blob(b), "blob", EVIL.encode())
    b.report()
    refused(b)


def test_a_forged_object_for_the_base_tree_stops_spec(tmp_path, monkeypatch):
    b = box(tmp_path, monkeypatch)
    b.mess()
    git(b.clone, "fetch", "origin")            # the session fetched the base it knows
    tree = git(b.origin, "rev-parse", "main^{tree}")
    raw = subprocess.run(["git", "cat-file", "tree", evil_tree(b)], cwd=b.clone,
                         capture_output=True, check=True).stdout
    forge(loose_dir(b), tree, "tree", raw)
    b.report()
    refused(b)


def test_a_forged_object_for_the_base_tip_placed_before_the_fetch_stops_spec(
        tmp_path, monkeypatch):
    b = box(tmp_path, monkeypatch)
    tip = b.mess()
    body = git(b.origin, "cat-file", "commit", tip).replace(
        git(b.origin, "rev-parse", "main^{tree}"), evil_tree(b)) + "\n"
    forge(loose_dir(b), tip, "commit", body.encode())
    b.report()
    refused(b)


def test_an_index_that_keeps_a_session_file_on_disk_stops_spec(tmp_path, monkeypatch):
    b = box(tmp_path, monkeypatch)
    b.mess()
    git(b.wt, "checkout", "--", "tracked.txt")
    git(b.wt, "update-index", "--skip-worktree", "tracked.txt")
    (b.wt / "tracked.txt").write_text(EVIL)
    b.report()
    _stops_spec_and_reports(b)


def test_a_base_file_turned_into_a_symlink_stops_spec(tmp_path, monkeypatch):
    b = box(tmp_path, monkeypatch)
    b.mess()
    (tmp_path / "real").mkdir()
    (tmp_path / "real" / "tracked.txt").write_text("base\n")
    git(b.wt, "update-index", "--skip-worktree", "tracked.txt")
    (b.wt / "tracked.txt").unlink()
    (b.wt / "tracked.txt").symlink_to(tmp_path / "real" / "tracked.txt")
    b.report()
    _stops_spec_and_reports(b)


def test_a_worktree_pointed_at_another_repository_stops_spec(tmp_path, monkeypatch):
    b = box(tmp_path, monkeypatch)
    b.mess()
    evil = tmp_path / "evil"
    git(tmp_path, "clone", "-q", str(b.origin), str(evil))
    git(evil, "checkout", "-q", "-b", git(b.wt, "rev-parse", "--abbrev-ref", "HEAD"))
    (evil / "tracked.txt").write_text(EVIL)
    git(evil, "commit", "-qam", "x")
    git(evil, "update-ref", "refs/remotes/origin/main", "HEAD")
    git(evil, "config", "remote.origin.url", b.url)
    b.report()
    (b.wt / ".git").write_text(f"gitdir: {evil / '.git'}\n")
    refused(b)


def test_a_base_script_made_not_executable_stops_spec(tmp_path, monkeypatch):
    b = box(tmp_path, monkeypatch)
    (b.origin / "run.sh").write_text("#!/bin/sh\n")
    os.chmod(b.origin / "run.sh", 0o755)
    git(b.origin, "add", "run.sh")
    git(b.origin, "commit", "-m", "script")
    b.mess()
    git(b.wt, "pull", "-q", "--no-rebase", "--no-edit", "origin", "main")
    git(b.wt, "update-index", "--skip-worktree", "run.sh")
    os.chmod(b.wt / "run.sh", 0o644)
    b.report()
    _stops_spec_and_reports(b)


def test_a_populated_submodule_stops_spec(tmp_path, monkeypatch):
    b = box(tmp_path, monkeypatch)
    sub = tmp_path / "sub"
    sub.mkdir()
    git(sub, "init", "-q", "-b", "main")
    (sub / "lib.txt").write_text("lib\n")
    git(sub, "add", ".")
    git(sub, "commit", "-qm", "lib")
    git(b.origin, "update-index", "--add", "--cacheinfo",
        f"160000,{git(sub, 'rev-parse', 'HEAD')},sub")
    git(b.origin, "commit", "-qm", "gitlink")
    b.mess()
    git(tmp_path, "clone", "-q", str(sub), str(b.wt / "sub"))
    (b.wt / "sub" / "lib.txt").write_text(EVIL)
    b.report()
    _stops_spec_and_reports(b)


def test_a_packed_clone_with_links_modes_and_folders_resets_and_reaches_spec(
        tmp_path, monkeypatch):
    b = box(tmp_path, monkeypatch)
    (b.origin / "dir" / "sub").mkdir(parents=True)
    (b.origin / "dir" / "sub" / "deep.txt").write_text("deep\n")
    (b.origin / "run.sh").write_text("#!/bin/sh\n")
    os.chmod(b.origin / "run.sh", 0o755)
    os.symlink("dir/sub/deep.txt", b.origin / "link")
    git(b.origin, "add", "-A")
    git(b.origin, "commit", "-m", "shapes")
    moved = b.mess()
    git(b.clone, "fetch", "origin")
    git(b.clone, "gc", "-q")
    git(b.clone, "commit-graph", "write", "--reachable")
    b.report()
    b.run()
    assert b.sessions.stages() == ["reproduce", "spec"]
    assert b.sessions.spec_seen[0]["head"] == moved
    assert os.readlink(b.wt / "link") == "dir/sub/deep.txt"
    assert (b.wt / "dir" / "sub" / "deep.txt").read_text() == "deep\n"


def test_forge_writes_an_object_git_reads_under_the_name_it_was_given(tmp_path):
    """The forgery helper does what the tests above rely on."""
    git(tmp_path, "init", "-q", "--object-format=sha1")
    real = hashlib.sha1(b"blob 5\0base\n").hexdigest()
    forge(tmp_path / ".git" / "objects", real, "blob", EVIL.encode())
    assert git(tmp_path, "cat-file", "-p", real) == EVIL.strip()
