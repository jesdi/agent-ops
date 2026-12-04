"""Per-task worktree provisioning and merged-task teardown. Worktrees of crashed/failed tasks are never auto-deleted — preserved for autopsy."""
from __future__ import annotations

import hashlib
import json
import os
import re
import secrets
import shutil
import stat
import subprocess
import tempfile
import threading
from contextlib import contextmanager, suppress
from pathlib import Path

from dispatcher import containers, host_auth
from dispatcher.config import Repository

HOOKS_DIR = Path(__file__).resolve().parent.parent / "hooks"

# A task worktree, the clone and the runtime homes are mounted into the
# session's container, so a session can plant a symlink at any path the
# dispatcher writes there, or swap a directory for one. Every dispatcher write
# into such a place goes through the three functions below: the directory is
# opened once, component by component, without following a symlink, and the
# file is created and renamed relative to that descriptor. A rename replaces a
# symlink at the destination instead of following it, and a directory swapped
# after the open cannot redirect the write.
_DIR_FLAGS = os.O_RDONLY | os.O_DIRECTORY | getattr(os, "O_NOFOLLOW", 0)


@contextmanager
def _real_dir(root: str | Path, *parts: str, create: bool = True):
    """A descriptor of <root>/<parts...>, each part a real directory, never
    a symlink. Only the last part is made when missing (and `create`): the
    ones above it must be there. Raises OSError otherwise."""
    fd = os.open(root, os.O_RDONLY | os.O_DIRECTORY)
    try:
        for part in parts:
            if create and part == parts[-1]:
                with suppress(FileExistsError):
                    os.mkdir(part, dir_fd=fd)
            try:
                nxt = os.open(part, _DIR_FLAGS, dir_fd=fd)
            except OSError as exc:
                raise OSError(exc.errno, f"{Path(root, *parts)}: {part!r} is not a "
                              f"real directory (a symlink?); nothing written") from exc
            os.close(fd)
            fd = nxt
        yield fd
    finally:
        os.close(fd)


def _plain_name(name: str) -> str:
    if not name or name in (".", "..") or "/" in name or "\0" in name:
        raise ValueError(f"not a plain file name: {name!r}")
    return name


def write_task_identity(wt: str | Path, issue: int, repository: str, branch: str) -> None:
    """.agent/task.json: the Stop hook's ping identity and the guardrail's
    branch. Always written from the dispatcher's own task state."""
    write_worktree_file(wt, ".agent", "task.json", json.dumps(
        {"issue": issue, "repository": repository, "branch": branch}))


def write_worktree_file(root: str | Path, subdir: str, name: str,
                        data: str | bytes, mode: int | None = 0o644) -> None:
    """Write <root>/<subdir>/<name> whole (temp file, then rename), never
    through a symlink: the symlink-safe variant of `state.write_atomic`.
    `subdir` may hold several components. A failed write
    leaves no temp file behind. `mode` None keeps the mode of the regular
    file that is replaced, and makes a new file 0600."""
    name = _plain_name(name)
    raw = data.encode() if isinstance(data, str) else data
    tmp = f".{name}.{secrets.token_hex(6)}.tmp"
    with _real_dir(root, *Path(subdir).parts) as dfd:
        fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL
                     | getattr(os, "O_NOFOLLOW", 0), 0o600, dir_fd=dfd)
        try:
            with os.fdopen(fd, "wb") as fh:
                fh.write(raw)
                os.fchmod(fh.fileno(), _kept_mode(dfd, name) if mode is None else mode)
            os.replace(tmp, name, src_dir_fd=dfd, dst_dir_fd=dfd)
        except BaseException:
            with suppress(OSError):
                os.unlink(tmp, dir_fd=dfd)
            raise


def unlink_symlinked_agent(wt: str | Path) -> None:
    """A symlink at <wt>/.agent is removed itself, never followed. A directory
    inside the worktree (never under `.git`) that it pointed to takes its place;
    otherwise the next write makes a real directory. A real directory or nothing
    is left alone."""
    agent = Path(wt) / ".agent"
    if not agent.is_symlink():
        return
    root, target = Path(wt).resolve(), agent.resolve()
    agent.unlink()
    if _own_dir(root, target):
        target.rename(agent)


def _own_dir(root: Path, target: Path) -> bool:
    """A directory inside the worktree `root`, never `root` itself nor under `.git`."""
    return (target != root and target.is_relative_to(root) and target.is_dir()
            and ".git" not in target.relative_to(root).parts)


def remove_worktree_file(root: str | Path, subdir: str, name: str) -> None:
    """Remove <root>/<subdir>/<name>, never through a symlinked directory
    (a symlink at <name> is removed itself, not followed). A missing file or
    directory is fine."""
    name = _plain_name(name)
    with suppress(FileNotFoundError), \
            _real_dir(root, *Path(subdir).parts, create=False) as dfd:
        os.unlink(name, dir_fd=dfd)


def _kept_mode(dfd: int, name: str) -> int:
    try:
        st = os.stat(name, dir_fd=dfd, follow_symlinks=False)
    except OSError:
        return 0o600
    return stat.S_IMODE(st.st_mode) if stat.S_ISREG(st.st_mode) else 0o600


def append_worktree_file(root: str | Path, subdir: str, name: str, text: str) -> None:
    """Append to <root>/<subdir>/<name>: only to a regular file with one
    name (no symlink, no hard link to a file elsewhere)."""
    with _real_dir(root, *Path(subdir).parts) as dfd:
        fd = os.open(_plain_name(name), os.O_WRONLY | os.O_APPEND | os.O_CREAT
                     | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0),
                     0o644, dir_fd=dfd)
        with os.fdopen(fd, "a") as fh:
            st = os.fstat(fh.fileno())
            if not stat.S_ISREG(st.st_mode) or st.st_nlink != 1:
                raise OSError(f"{Path(root, subdir, name)} is not a plain file; "
                              f"nothing appended")
            fh.write(text)


def read_worktree_file(root: str | Path, subdir: str, name: str,
                       max_bytes: int = 1024 * 1024) -> bytes | None:
    """The bytes of the regular file <root>/<subdir>/<name>, read without
    following a symlink at any component; None when there is no such file."""
    try:
        with _real_dir(root, *Path(subdir).parts) as dfd:
            fd = os.open(_plain_name(name), os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0)
                         | getattr(os, "O_NONBLOCK", 0), dir_fd=dfd)
            with os.fdopen(fd, "rb") as fh:
                if not stat.S_ISREG(os.fstat(fh.fileno()).st_mode):
                    return None
                raw = fh.read(max_bytes + 1)
    except OSError:
        return None
    return raw if len(raw) <= max_bytes else None


def _write_log(log: Path, text: str) -> None:
    write_worktree_file(log.parent.parent, log.parent.name, log.name, text)


def _sh(args: list[str], cwd: str, timeout: int = 300,
        log: Path | None = None, env: dict | None = None) -> None:
    try:
        proc = subprocess.run(args, cwd=cwd, capture_output=True, text=True,
                              timeout=timeout, env=env)
    except subprocess.TimeoutExpired as exc:
        if log is not None:
            def _decode(v):
                if v is None:
                    return ""
                if isinstance(v, bytes):
                    return v.decode(errors="replace")
                return v
            _write_log(log, _decode(exc.stdout) + _decode(exc.stderr))
        raise
    if log is not None:
        _write_log(log, proc.stdout + proc.stderr)
    if proc.returncode != 0:
        raise subprocess.CalledProcessError(proc.returncode, args,
                                            proc.stdout, proc.stderr)


def _branch_exists(clone_path: str, branch: str, env: dict | None = None) -> bool:
    """Tolerant probe: a missing clone_path or any git error reads as
    'branch absent' so create_workspace falls through to today's -b
    creation path — the probe itself must never raise."""
    try:
        proc = subprocess.run(
            ["git", "rev-parse", "--verify", "--quiet", f"refs/heads/{branch}"],
            cwd=clone_path, capture_output=True, text=True, timeout=30, env=env)
    except (OSError, subprocess.SubprocessError):
        return False
    return proc.returncode == 0


def _worktree_registered_at(clone_path: str, branch: str, env: dict | None) -> str | None:
    """Return the worktree path where `branch` is currently registered
    according to `git worktree list --porcelain`, or None if it isn't
    registered anywhere (or the probe couldn't run — tolerant like
    `_branch_exists`, since this only ever guards the `-f` add and must
    not itself become a false-positive quarantine reason). Used so `-f`
    only ever resolves the "registered but missing" case it exists for,
    never silently creates a second live checkout of a branch that's
    already checked out elsewhere (e.g. after an operator relocates a
    crashed worktree with `git worktree move`)."""
    try:
        proc = subprocess.run(
            ["git", "worktree", "list", "--porcelain"],
            cwd=clone_path, capture_output=True, text=True, timeout=30, env=env)
    except (OSError, subprocess.SubprocessError):
        return None
    if proc.returncode != 0:
        return None
    path = None
    for line in proc.stdout.splitlines():
        if line.startswith("worktree "):
            path = line[len("worktree "):]
        elif line == f"branch refs/heads/{branch}":
            return path
    return None


def _mark_provisioned(wt: str) -> None:
    """Write a positive completion marker right after `git worktree add`
    (either form) returns successfully, so a later reuse can tell "this
    directory is a complete checkout" apart from "this directory is
    wreckage left by an add killed mid-run" without relying solely on the
    deleted-tracked-file heuristic in _worktree_health_issue."""
    write_worktree_file(wt, ".agent", "provisioned", "")


def _status_porcelain_probe(wt: str) -> subprocess.CompletedProcess | None:
    """Run `git status --porcelain` with a generous timeout, retrying once
    on a timeout or execution error before giving up. Returns None if the
    probe could not be run even after the retry — that "probe could not
    run" outcome must never be treated as "probe found a problem" (a large
    worktree on a cold or contended volume can legitimately be slow)."""
    for attempt in range(2):
        try:
            return subprocess.run(
                ["git", "-C", wt, "status", "--porcelain"],
                capture_output=True, text=True, timeout=120)
        except (OSError, subprocess.SubprocessError):
            if attempt == 1:
                return None
    return None


def _worktree_health_issue(wt: str, branch: str) -> str | None:
    """Cheap check for whether an existing worktree directory is a
    complete, correctly-attached checkout rather than the wreckage of a
    `git worktree add` killed mid-run. No caller wraps this in a timeout;
    its own internal budget is up to ~270s (a 30s rev-parse plus a 120s
    status probe retried once). Reads nothing but git metadata and the
    working tree; it deletes
    nothing, though `git status` can rewrite the index stat cache. Returns
    None when the worktree looks healthy, or a short description of
    what's wrong otherwise."""
    if not (Path(wt) / ".git").exists():
        return "missing .git"
    try:
        head = subprocess.run(
            ["git", "-C", wt, "rev-parse", "--abbrev-ref", "HEAD"],
            capture_output=True, text=True, timeout=30)
    except (OSError, subprocess.SubprocessError) as exc:
        return f"branch check failed to run: {exc}"
    if head.returncode != 0:
        return f"git rev-parse HEAD failed: {head.stderr.strip()}"
    if head.stdout.strip() != branch:
        return f"on branch {head.stdout.strip()!r}, expected {branch!r}"

    if (Path(wt) / ".agent" / "provisioned").exists():
        # Positive completion marker from a prior successful `git
        # worktree add`: skip the deleted-tracked-file heuristic below
        # entirely, so setup-step code that legitimately deletes and
        # regenerates a tracked file (a lockfile, a staged rename under
        # status.renames=false) can't get this worktree permanently
        # quarantined on retry. Worktrees provisioned before this marker
        # existed simply fall through to the status check below.
        return None

    status = _status_porcelain_probe(wt)
    if status is None:
        # Probe never ran (timeout/error, even after a retry) — benign,
        # like _branch_exists: we can't conclude corruption from a probe
        # that never executed.
        return None
    if status.returncode != 0:
        return f"git status --porcelain failed: {status.stderr.strip()}"
    for line in status.stdout.splitlines():
        if "D" in line[:2]:
            return f"deleted tracked file(s) present, e.g. {line.strip()!r}"
    return None


def _seed_claude_state(wt: str) -> None:
    """Merge-write claude-home/.claude.json so stage containers never stall
    on an interactive dialog nobody is attached to answer: complete
    onboarding once, and pre-trust this worktree (the folder-trust dialog
    is per-directory, and every task gets a fresh worktree path).
    .claude.json is machine state — only these keys are asserted, the rest
    is preserved; an unreadable file starts fresh rather than failing
    provisioning."""
    state_dir = Path(containers._state_dir())
    state_dir.mkdir(parents=True, exist_ok=True)
    data = _json_object(read_worktree_file(state_dir, "claude-home", ".claude.json"))
    data["hasCompletedOnboarding"] = True
    projects = data.get("projects")
    data["projects"] = projects = projects if isinstance(projects, dict) else {}
    trust = projects.get(wt)
    projects[wt] = trust = trust if isinstance(trust, dict) else {}
    trust["hasTrustDialogAccepted"] = True
    write_worktree_file(state_dir, "claude-home", ".claude.json",
                        json.dumps(data, indent=2) + "\n", mode=None)


def _json_object(raw: bytes | None) -> dict:
    """The JSON object in `raw`; {} for a missing, unparseable or other file."""
    try:
        data = json.loads(raw) if raw is not None else None
    except (ValueError, RecursionError):
        data = None
    return data if isinstance(data, dict) else {}


def install_stop_hook(wt: str) -> None:
    """Copy the Stop hook script into the worktree and point
    .claude/settings.local.json's hooks.Stop at it. Runs at provisioning and
    on every launch/resume, so a stale or deleted hook heals. Only hooks.Stop
    is asserted; other settings keys survive, and a missing, unparseable or
    non-object file is replaced."""
    # 0755: the box's checkout of the source may lack +x.
    write_worktree_file(wt, ".agent", "stop-hook.sh",
                        (HOOKS_DIR / "stop-hook.sh").read_bytes(), mode=0o755)
    settings = _json_object(read_worktree_file(wt, ".claude", "settings.local.json"))
    hooks = settings.get("hooks")
    settings["hooks"] = hooks = hooks if isinstance(hooks, dict) else {}
    # Anchor to $CLAUDE_PROJECT_DIR, not a bare relative path: Claude fires
    # the Stop hook with the session's current cwd, which need not be the
    # worktree root. A relative command 404s from any subdir, the waiting
    # ping never fires, and the task hangs unparked forever.
    hooks["Stop"] = [{"hooks": [{
        "type": "command",
        "command": "$CLAUDE_PROJECT_DIR/.agent/stop-hook.sh"}]}]
    # Whole or not at all: a live session may read it mid-resume.
    write_worktree_file(wt, ".claude", "settings.local.json",
                        json.dumps(settings, indent=2) + "\n")


LOCAL_STATE = (".agent/", ".claude/settings.local.json")


def exclude_local_state(clone_path: str) -> None:
    """Keep the dispatcher's files in a task worktree out of `git status`,
    so a session's `git add -A` never commits them. git reads info/exclude
    from the common directory only, never from a worktree's own, so the
    lines go in the clone's. Lines already there are kept, none is added twice.

    `clone_path` is the repository's configured clone, never a path taken from a
    task worktree or from git: a worktree's `.git` file and the clone's git
    metadata are session-writable, and would name any directory on the host.
    The file is the fixed <clone_path>/.git/info/exclude, and `.git` and
    `info` must be real directories there (write_worktree_file). Anything
    else raises OSError."""
    raw = read_worktree_file(clone_path, ".git/info", "exclude")
    text = raw.decode(errors="replace") if raw is not None else ""
    missing = [line for line in LOCAL_STATE if line not in text.splitlines()]
    if missing:
        if text and not text.endswith("\n"):
            text += "\n"
        write_worktree_file(clone_path, ".git/info", "exclude",
                            text + "\n".join(missing) + "\n")


class MissingBaseError(RuntimeError):
    """The task's base is not a branch on origin."""


def _git_ok(args: list[str], cwd: str, env: dict | None) -> bool:
    try:
        _sh(args, cwd=cwd, env=env)
    except subprocess.CalledProcessError:
        return False
    return True


def _fetch_base(repository: Repository, base: str, env: dict | None) -> str:
    """Fetch origin and return the tracking ref of `base`, fetched by its exact
    name. origin itself is asked whether the branch exists (ls-remote exits 2
    when it does not), and the explicit refspec updates the tracking ref
    whatever remote.origin.fetch maps, so a stale ref of a deleted base, or one
    a narrow refspec never prunes, never passes for the base."""
    _sh(["git", "fetch", "--prune", "origin"], cwd=repository.clone_path, env=env)
    head = f"refs/heads/{base}"
    try:
        _sh(["git", "ls-remote", "--exit-code", "origin", head], cwd=repository.clone_path, env=env)
    except subprocess.CalledProcessError as exc:
        if exc.returncode == 2:
            raise MissingBaseError(f"base branch {base!r} is not on origin") from exc
        raise
    ref = f"refs/remotes/origin/{base}"
    _sh(["git", "fetch", "origin", f"+{head}:{ref}"], cwd=repository.clone_path, env=env)
    return ref


def _check_reused_base(repository: Repository, branch: str, base_ref: str,
                       env: dict | None) -> None:
    """A reused task branch must hold no commit outside the base: one made
    from another base (the issue's base line edited between a failed
    provisioning and its retry) would carry that base's commits into the PR."""
    if not _git_ok(["git", "merge-base", "--is-ancestor", branch, base_ref],
                   repository.clone_path, env):
        raise RuntimeError(
            f"branch {branch!r} has commits outside {base_ref!r}; refusing "
            f"to reuse it for that base — this needs manual inspection")


def _advance_to_base(wt: str, base_ref: str) -> None:
    """Move a reused checkout to the tip of its base. _check_reused_base has
    shown the branch holds no commit of its own, so this is a fast-forward; it
    keeps a checkout made from an older base (main, before the issue named
    feat/new-cart) or an older tip of the same base from starting behind."""
    _sh(["git", "merge", "--ff-only", "--quiet", base_ref], cwd=wt)


def _check_not_checked_out_elsewhere(repository: Repository, branch: str,
                                     wt: str, env: dict | None) -> None:
    other = _worktree_registered_at(repository.clone_path, branch, env)
    if other is not None and os.path.realpath(other) != os.path.realpath(wt):
        raise RuntimeError(
            f"branch {branch!r} is already checked out at {other!r}; "
            f"refusing to `git worktree add -f` a second checkout at "
            f"{wt!r} — this needs manual inspection, not a silent -f")


def _run_setup(repository: Repository, issue: int, wt: str) -> None:
    name = f"task-{repository.name}-{issue}-setup"
    try:
        _sh(containers.setup_cmd(name, wt, repository.setup_cmd, repository.clone_path),
            cwd=wt, timeout=containers.SETUP_TIMEOUT,
            log=Path(wt) / ".agent" / "setup.log")
    except subprocess.TimeoutExpired:
        # Killing the podman client leaves the container running and its
        # name taken; free it so a retry can start setup again (#17).
        with suppress(OSError, subprocess.SubprocessError):
            subprocess.run(["podman", "rm", "-f", name],
                           capture_output=True, timeout=60)
        raise


def create_workspace(repository: Repository, issue: int, base: str = "main",
                     dry_run: bool = False,
                     auth: host_auth.HostAuth = host_auth.STORED) -> str:
    """Every git call in the clone runs on `auth`, the pass's host credential
    for the repository (the fetches need it; the local calls carry it alike)."""
    wt = str(Path(repository.worktrees_path) / f"task-{issue}")
    branch = f"agent/task-{issue}"
    if dry_run:
        print(f"[dry-run] create worktree {wt} on {branch}")
        return wt
    env = auth.env(repository.repo)

    if Path(wt).exists():
        # Retry after a partial provisioning failure: the worktree (and
        # branch) were already created and only the setup step below
        # failed. Re-running `git worktree add` here would die on "already
        # exists" — reuse what's there and go straight to setup, but only
        # after confirming it's a complete checkout and not the wreckage
        # of a `git worktree add` killed mid-run (e.g. by the 300s
        # timeout), which would otherwise get silently claimed and
        # produce a PR missing arbitrary tracked files.
        problem = _worktree_health_issue(wt, branch)
        if problem is not None:
            raise RuntimeError(
                f"worktree {wt} exists but failed its health check "
                f"({problem}); refusing to reuse it — this needs manual "
                f"inspection, not a silent retry")
        base_ref = _fetch_base(repository, base, env)
        _check_reused_base(repository, branch, base_ref, env)
        _advance_to_base(wt, base_ref)
        _mark_provisioned(wt)
    elif _branch_exists(repository.clone_path, branch, env):
        # Worktree was removed (e.g. manual cleanup) but the branch
        # survived — attach a fresh worktree to it instead of trying to
        # (re)create the branch with -b, which would die on "already
        # exists". Use -f: if the directory was rm -rf'd but the worktree
        # is still registered, a plain `add` dies on "missing but already
        # registered worktree"; -f succeeds and deletes/prunes nothing.
        # But a single -f is also enough to add a worktree on a branch
        # that's already checked out somewhere ELSE (e.g. an operator
        # preserved a crashed tree via `git worktree move`) — guard
        # against that before touching -f: it must only ever resolve the
        # registered-but-missing case it exists for.
        _check_not_checked_out_elsewhere(repository, branch, wt, env)
        base_ref = _fetch_base(repository, base, env)
        _check_reused_base(repository, branch, base_ref, env)
        _sh(["git", "worktree", "add", "-f", wt, branch], cwd=repository.clone_path, env=env)
        _advance_to_base(wt, base_ref)
        _mark_provisioned(wt)
    else:
        base_ref = _fetch_base(repository, base, env)
        _sh(["git", "worktree", "add", "-b", branch, wt, base_ref],
            cwd=repository.clone_path, env=env)
        _mark_provisioned(wt)
    if repository.setup_cmd:
        _run_setup(repository, issue, wt)

    write_task_identity(wt, issue, repository.name, branch)

    exclude_local_state(repository.clone_path)

    install_stop_hook(wt)

    _seed_claude_state(wt)
    return wt


def remove_workspace(repository: Repository, wt: str, branch: str,
                     dry_run: bool = False) -> None:
    """Merged-task teardown — the ONE sanctioned worktree deletion (the
    module rule "worktrees are never auto-deleted" still holds for crashed
    and failed tasks, which keep theirs for autopsy). Best-effort at every
    step: the branch is merged, so nothing here is load-bearing, and a
    failure must not abort the done path. The session could write the clone's
    metadata, so every git call runs no hook and no command its config names."""
    if dry_run:
        print(f"[dry-run] remove worktree {wt} and local branch {branch}")
        return
    clone = repository.clone_path
    try:
        _quiet_git(wt, None, "worktree", "remove", "--force", wt, cwd=clone)
    except (OSError, ResetError):
        shutil.rmtree(wt, ignore_errors=True)
        try:
            _quiet_git(clone, None, "worktree", "prune")
        except (OSError, ResetError):
            pass
    try:
        _quiet_git(clone, None, "branch", "-D", branch)
    except (OSError, ResetError):
        pass  # already gone, never created locally, or its config is refused


def workspace_gone(repository: Repository, wt: str, branch: str) -> bool:
    """Neither the task's worktree nor its local branch is left."""
    if Path(wt).exists():
        return False
    listed = subprocess.run(["git", "branch", "--list", branch], cwd=repository.clone_path,
                            capture_output=True, text=True, check=True)
    return not listed.stdout.strip()


class ResetError(RuntimeError):
    """The worktree could not be reset to its base; nothing past the failed check
    or fetch was changed."""


# Keys of the repository's own config that make git run a command, or go somewhere
# the dispatcher did not name, on a fetch or a reset: a session that set one is refused.
_UNSAFE_KEYS = re.compile(
    r"^(core\.(sshcommand|gitproxy|askpass|worktree|pager|editor|attributesfile|alternaterefscommand)"
    r"|credential\..*|protocol\..*|url\..*\.(push)?insteadof|remote\..*\.(proxy|uploadpack|receivepack|"
    r"vcs)|http\..*|include(if\..*)?\.path|diff\.external|alias\..*)$")


def _quiet_git(wt: str, env: dict | None, *args: str, cwd: str | None = None) -> str:
    """One git call whose output is returned, on a repository whose metadata a
    session could write: no hook runs, no fsmonitor command, no replace ref swaps an
    object, no content filter of the repository's config (each one's smudge, clean
    and process are emptied), and a repository config that makes git run a command
    or go elsewhere (_UNSAFE_KEYS) is refused."""
    cwd = cwd or wt
    return _run_git(_quiet_options(wt, cwd, env), args, cwd, env)


def _quiet_options(wt: str, cwd: str, env: dict | None) -> list[str]:
    # Only the repository's own config can have been written by the session; read
    # where the command runs, and in the worktree, whose own config also applies.
    raw = set().union(*(_local_keys(where, env) for where in {wt, cwd}))
    _refuse_unsafe(raw)
    drivers = _filter_drivers(raw)
    # --no-replace-objects also reaches the git processes this one starts.
    return ["--no-replace-objects", "-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false",
           "-c", "protocol.ext.allow=never",
           *(arg for d in drivers for arg in (
               "-c", f"filter.{d}.smudge=", "-c", f"filter.{d}.clean=",
               "-c", f"filter.{d}.process=", "-c", f"filter.{d}.required=false"))]


def _local_keys(where: str, env: dict | None) -> set[str]:
    """The keys the repository's own config (local and worktree scope) sets where
    git runs in `where`, as written: a filter's name is case-sensitive."""
    probe = subprocess.run(["git", "config", "-z", "--show-scope", "--list"], cwd=where,
                           capture_output=True, text=True, timeout=60, env=env)
    if probe.returncode != 0:
        raise ResetError(f"the repository config cannot be read: {probe.stderr.strip()[:200]}")
    return _scoped_keys(probe.stdout)


def _scoped_keys(listing: str) -> set[str]:
    return {key for scope, key, _ in _entries(listing) if scope in ("local", "worktree")}


def _entries(listing: str) -> list[tuple[str, str, str]]:
    """(scope, key, value) of each entry of `git config -z --show-scope --list`."""
    tokens = listing.split("\0")[:-1]   # scope NUL key LF value NUL, repeated
    if len(tokens) % 2:
        raise ResetError("the repository config could not be parsed")
    return [(scope, *entry.partition("\n")[::2]) for scope, entry in zip(tokens[::2], tokens[1::2])]


def _refuse_foreign_origin(repository: Repository, wt: str, env: dict | None) -> None:
    """Refuse a clone whose `origin` is not the repository's own GitHub URL, which a
    session that wrote the clone's config could point at a repository it controls."""
    listing = _quiet_git(wt, env, "config", "-z", "--show-scope", "--list",
                         cwd=repository.clone_path)
    if "remote.origin.mirror" in _scoped_keys(listing):
        raise ResetError("the repository config sets remote.origin.mirror; refusing to fetch")
    url = _origin_url(_entries(listing))
    if not _is_github_url_of(url, repository.repo):
        raise ResetError(f"origin is {url[:200]!r}, not {repository.repo}; refusing to fetch")


def _origin_url(entries: list[tuple[str, str, str]]) -> str:
    urls = [value for _, key, value in entries if key == "remote.origin.url"]
    if len(urls) != 1:
        raise ResetError(f"origin has {len(urls)} URLs, not one; refusing to fetch")
    return urls[0]


def _is_github_url_of(url: str, repo: str) -> bool:
    """`url` is exactly an https or ssh GitHub URL of `repo`: no other host, user,
    port, path, query or surrounding space. ASCII only: a case-insensitive match of
    `str` would let look-alikes such as U+0131 or U+017F stand in for i and s."""
    if not url.isascii():
        return False
    name = re.escape(repo)
    return re.fullmatch(rf"(?:https://github\.com/{name}(?:\.git)?/?"
                        rf"|ssh://git@github\.com/{name}(?:\.git)?"
                        rf"|git@github\.com:{name}(?:\.git)?)", url,
                        re.IGNORECASE | re.ASCII) is not None


def _refuse_unsafe(raw: set[str]) -> None:
    unsafe = sorted({k.lower() for k in raw if _UNSAFE_KEYS.match(k.lower())})
    if unsafe:
        raise ResetError(f"the repository config sets {', '.join(unsafe)}; refusing to run git")


def _filter_drivers(raw: set[str]) -> list[str]:
    drivers = sorted({k.split(".", 1)[1].rsplit(".", 1)[0] for k in raw
                      if k.lower().startswith("filter.")})
    _refuse_filter_names(drivers)
    return drivers


def _refuse_filter_names(drivers: list[str]) -> None:
    if any("=" in d for d in drivers):
        raise ResetError("a filter name in the repository config cannot be overridden; refusing to run git")


def _run_git(off: list[str], args: tuple[str, ...], cwd: str, env: dict | None) -> str:
    try:
        done = subprocess.run(["git", *off, *args], cwd=cwd, capture_output=True, text=True,
                              timeout=300, env=env)
    except (OSError, subprocess.SubprocessError) as exc:
        raise ResetError(f"git {args[0]} could not run: {exc}") from exc
    if done.returncode != 0:
        raise ResetError(f"git {' '.join(args[:2])} failed: {done.stderr.strip()[:300]}")
    return done.stdout.strip()


def reset_to_base(repository: Repository, wt: str, branch: str, base: str,
                  auth: host_auth.HostAuth = host_auth.STORED) -> None:
    """Put the task's worktree on the freshly fetched origin/<base>, on its own
    branch, with every tracked and untracked change gone except under `.agent/`
    and what git ignores (setup output such as `.venv` is never reinstalled, so
    no `-x`; two `-f` also remove nested Git directories). Every check and the
    fetch come before the first change: a worktree on another branch, or a failed
    fetch, leaves it as it was. Raises ResetError."""
    env = auth.env(repository.repo)
    if not (Path(wt) / ".git").is_file():
        raise ResetError(f"{wt} is not a git worktree")
    head = _quiet_git(wt, env, "rev-parse", "--abbrev-ref", "HEAD")
    if head != branch:
        raise ResetError(f"the worktree is on {head!r}, not on {branch!r}")
    ref = f"refs/remotes/origin/{base}"
    _refuse_foreign_store(repository, wt, env)
    _refuse_foreign_origin(repository, wt, env)
    _refuse_tampered_store(wt, env)
    # --refmap= : the clone's remote.origin.fetch maps the fetched branch to no other ref.
    _quiet_git(wt, env, "fetch", "--refmap=", "origin", f"+refs/heads/{base}:{ref}",
               cwd=repository.clone_path)
    tip = _quiet_git(wt, env, "rev-parse", "--verify", ref, cwd=repository.clone_path)
    files = _verified_files(wt, env, tip)
    _quiet_git(wt, env, "reset", "--hard", tip)
    _quiet_git(wt, env, "clean", "-ffd", "--", ".", ":(exclude).agent")
    if _quiet_git(wt, env, "rev-parse", "HEAD") != tip:
        raise ResetError("the worktree is not on the base after its reset")
    _refuse_changed_files(wt, files)


# Files of a git directory that swap or add objects or history behind a name: the
# session could write them; a clone made by `git clone` has none.
_TAMPERING = ("objects/info/alternates", "objects/info/http-alternates", "info/grafts")


def _refuse_foreign_store(repository: Repository, wt: str, env: dict | None) -> None:
    """Refuse a worktree whose `.git` file, which the session could rewrite, names a
    repository other than the configured clone: its refs and objects would be the
    session's, and the reset and every check after the fetch read them."""
    def common(where: str) -> str:
        return os.path.realpath(_quiet_git(wt, env, "rev-parse", "--path-format=absolute",
                                           "--git-common-dir", cwd=where))
    if common(wt) != common(repository.clone_path):
        raise ResetError("the worktree is not a worktree of the configured clone; refusing to fetch")


def _refuse_tampered_store(wt: str, env: dict | None) -> None:
    """Refuse a clone whose object store reads from elsewhere, whose history is
    grafted, or that holds a replace ref, before anything is fetched."""
    dirs = _quiet_git(wt, env, "rev-parse", "--git-dir", "--git-common-dir").splitlines()
    for d in dirs:
        for name in _TAMPERING:
            if os.path.lexists(os.path.join(wt, d, name)):
                raise ResetError(f"the clone has {name}; refusing to fetch")
    if _quiet_git(wt, env, "for-each-ref", "--count=1", "--format=x", "refs/replace/"):
        raise ResetError("the clone has a replace ref; refusing to fetch")


def _verified_files(wt: str, env: dict | None, tip: str) -> dict[bytes, tuple[bytes, str]]:
    """Every file of the fetched tip, path -> (mode, blob name), read from a store the
    session could write and trusted only because each object, the tip's commit, its
    trees and their blobs, hashes to its name. git does not rehash a tree or blob it
    reads, so a forged one would otherwise be checked out under the real name.
    A submodule's commit is not read: it is never checked out."""
    (commit,) = _read_verified(wt, env, [tip], "commit")
    if not commit.startswith(b"tree "):
        raise ResetError(f"the base commit {tip} has no tree; refusing the base")
    trees, files = {b"": commit[5:commit.index(b"\n")].decode()}, {}
    while trees:
        trees = _read_level(wt, env, trees, files, len(tip) // 2)
    blobs = sorted({name for mode, name in files.values() if mode not in (b"40000", b"160000")})
    for _ in _read_verified(wt, env, blobs, "blob"):
        pass
    return files


def _read_level(wt: str, env: dict | None, level: dict[bytes, str],
                files: dict[bytes, tuple[bytes, str]], width: int) -> dict[bytes, str]:
    """Add the entries of the verified trees of `level` (folder prefix -> tree name) to
    `files`; the next level down."""
    below = {}
    for data, prefix in zip(_read_verified(wt, env, list(level.values()), "tree"), level):
        for mode, path, name in _tree_entries(data, prefix, width):
            if mode == b"40000":
                below[path + b"/"] = name
            files[path] = (mode, name)
    return below


def _tree_entries(data: bytes, prefix: bytes, width: int):
    i = 0
    while i < len(data):
        space, nul = data.index(b" ", i), data.index(b"\0", i)
        yield data[i:space], prefix + data[space + 1:nul], data[nul + 1:nul + 1 + width].hex()
        i = nul + 1 + width
    if i != len(data):
        raise ResetError("a base tree could not be parsed; refusing the base")


_CHUNK = 1 << 20
_MAX_TREE = 64 << 20        # a commit or tree held in memory to be parsed


def _hashed(kind: bytes, size: int, chunks, like: str) -> str:
    """The object name of `size` bytes of `kind` read from `chunks`, in the hash
    of `like`; a short read names no object."""
    h = hashlib.new("sha1" if len(like) == 40 else "sha256", kind + b" %d\0" % size)
    for chunk in chunks:
        h.update(chunk)
        size -= len(chunk)
    return h.hexdigest() if size == 0 else ""


def _read(stream, size: int):
    while size > 0:
        chunk = stream.read(min(size, _CHUNK))
        if not chunk:
            return
        size -= len(chunk)
        yield chunk


def _read_verified(wt: str, env: dict | None, names: list[str], kind: str):
    """The content of each named object of type `kind`, in order, each checked to
    hash to its name: one `git cat-file --batch`, read as it streams, given five
    minutes and no lazy fetch. A blob is hashed in chunks and not kept (None)."""
    env = {**(os.environ if env is None else env), "GIT_NO_LAZY_FETCH": "1"}
    try:
        with tempfile.TemporaryFile() as ask:
            ask.write("".join(f"{n}\n" for n in names).encode())
            ask.seek(0)
            with subprocess.Popen(["git", *_quiet_options(wt, wt, env), "cat-file", "--batch"],
                                  cwd=wt, env=env, stdin=ask, stdout=subprocess.PIPE,
                                  stderr=subprocess.DEVNULL) as cat:
                deadline = threading.Timer(300, cat.kill)
                deadline.start()
                try:
                    for name in names:
                        yield _one_verified(cat.stdout, name, kind)
                finally:
                    deadline.cancel()
                    cat.kill()
    except OSError as exc:
        raise ResetError(f"git cat-file could not run: {exc}") from exc


def _one_verified(stream, name: str, kind: str) -> bytes | None:
    size = _batch_size(stream.readline(), name, kind)
    if kind == "blob":
        data, chunks = None, _read(stream, size)
    elif size > _MAX_TREE:
        raise ResetError(f"the base {kind} {name} is too large to check; refusing the base")
    else:
        data = b"".join(_read(stream, size))
        chunks = [data]
    if _hashed(kind.encode(), size, chunks, name) != name:
        raise ResetError(f"the base {kind} {name} does not hash to its name; refusing the base")
    stream.read(1)
    return data


def _batch_size(header: bytes, name: str, kind: str) -> int:
    """The size `git cat-file --batch` gives for `name`, which must be a `kind`."""
    head = header.decode(errors="replace").split()
    if head[:2] != [name, kind] or len(head) != 3:
        raise ResetError(f"the base {kind} {name} is missing; refusing the base")
    return int(head[2])


def _refuse_changed_files(wt: str, files: dict[bytes, tuple[bytes, str]]) -> None:
    """Every folder of the base is a real folder, every submodule an empty one, and
    every file holds, byte for byte and with its executable bit, the verified blob:
    an index the session wrote can make a reset keep a file.
    ponytail: raw bytes, so a base whose .gitattributes converts on checkout (eol=crlf,
    working-tree-encoding) is refused; the box's repositories have none."""
    root = os.fsencode(wt)
    for path, (mode, name) in files.items():
        try:
            ok = _matches(os.path.join(root, path), mode, name)
        except OSError:
            ok = False
        if not ok:
            raise ResetError(f"{os.fsdecode(path)!r} is not the base's after the reset")


def _matches(full: bytes, mode: bytes, name: str) -> bool:
    st = os.lstat(full)
    check = {b"40000": _is_folder, b"160000": _is_empty_folder, b"120000": _is_link}.get(mode, _is_file)
    return check(full, st, mode, name)


def _is_folder(full: bytes, st: os.stat_result, mode: bytes, name: str) -> bool:
    return stat.S_ISDIR(st.st_mode)


def _is_empty_folder(full: bytes, st: os.stat_result, mode: bytes, name: str) -> bool:
    return stat.S_ISDIR(st.st_mode) and not os.listdir(full)


def _is_link(full: bytes, st: os.stat_result, mode: bytes, name: str) -> bool:
    target = os.readlink(full) if stat.S_ISLNK(st.st_mode) else b""
    return stat.S_ISLNK(st.st_mode) and _hashed(b"blob", len(target), [target], name) == name


def _is_file(full: bytes, st: os.stat_result, mode: bytes, name: str) -> bool:
    if not stat.S_ISREG(st.st_mode) or bool(st.st_mode & 0o100) != (mode == b"100755"):
        return False
    with open(full, "rb") as f:
        return _hashed(b"blob", st.st_size, _read(f, st.st_size), name) == name
