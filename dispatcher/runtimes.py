"""What differs between session CLIs, one record per provider: the home the
CLI keeps its state in, its env, its host binary, herdr's agent name, and
how it launches and resumes. Pure data plus string builders; no I/O. The
launcher (containers, sessions) reaches every provider-specific bit through
`runtime_for(model_id)`. See docs/specs/2026-09-24-codex-runtime-design.md."""
from __future__ import annotations

import shlex
from dataclasses import dataclass
from typing import Callable, Mapping

from dispatcher.models import PROVIDER_EFFORTS, split_model_id


@dataclass(frozen=True)
class Runtime:
    cli: str                # the CLI's name: its host install, mount and launch prefix
    home: str               # state-dir subdirectory mounted as the CLI's home
    mount: str              # where that home lands inside the container
    home_var: str           # env var that points the CLI at `mount`
    env: tuple[str, ...]    # extra -e flags: NAME passes the host's value, NAME=v sets it
    herdr_agent: str        # herdr's hint for the agent behind the podman wrapper
    launch_args: Callable[[str, str, str, str], str]  # (name, worktree, bare model, effort)
    resume_args: Callable[[str], str]  # raw session ID -> shell args with a literal ID
    # (prompt, bare model, effort) -> one-shot non-interactive args; the
    # prompt is a shell word the caller already quoted or substitutes.
    headless_args: Callable[[str, str, str], str]
    auth_file: str          # sole provider credential file exposed to inspection
    inspection_args: Callable[[str, str], list[str]]  # (bare model, effort), no shell quoting
    stream_args: Callable[[str, str], list[str]]  # (bare model, effort): inspection's, streaming JSON lines
    stream_text: Callable[[dict], str]  # one streamed JSON line -> the reply text it carries, or ""
    package: str = ""       # where the host package lands, "" = the lone binary at binary_mount

    @property
    def binary(self) -> str:
        """The host install under $HOME, mounted :ro at `binary_mount`."""
        return f".local/bin/{self.cli}"

    @property
    def binary_mount(self) -> str:
        return f"/usr/local/bin/{self.cli}"

    def launch(self, name: str, worktree: str, model: str, effort: str) -> str:
        """Interactive shell line; name, model and effort are shell-quoted
        here, and launch_args quotes whatever it builds from the worktree."""
        return (f"{self.cli} " + self.launch_args(
            shlex.quote(name), worktree, shlex.quote(model),
            shlex.quote(effort) if effort else ""))

    def headless(self, prompt: str, model: str, effort: str) -> str:
        """One-shot shell line; model and effort are shell-quoted here."""
        return f"{self.cli} {self.headless_args(prompt, shlex.quote(model), shlex.quote(effort) if effort else '')}"

    def inspection(self, model: str, effort: str) -> list[str]:
        """A text-only turn in a clean home; no repository tools or customizations."""
        return [self.cli, *self.inspection_args(model, effort)]

    def streaming(self, model: str, effort: str) -> list[str]:
        """A text-only turn like `inspection`, its reply streamed as JSON lines."""
        return [self.cli, *self.stream_args(model, effort)]

    def resume(self, session_id: str, message: str) -> str:
        """The args a launch takes to continue with the (quoted) message."""
        return " ".join(filter(None, (self.resume_args(session_id), message)))

    def resume_cmd(self, session_id: str, message: str = "") -> str:
        """The whole resume command line, e.g. for a crash repro."""
        return f"{self.cli} {self.resume(session_id, message)}"


def _claude_args(model: str, effort: str, output: tuple[str, ...] = ('text',)) -> list[str]:
    return ['-p', '--model', model, '--tools', '',
            '--safe-mode', '--restricted', '--strict-mcp-config',
            '--mcp-config', '{"mcpServers":{}}', '--setting-sources', '',
            '--no-session-persistence', '--output-format', *output,
            *(['--effort', effort] if effort else [])]


# The Sentry intake session's whole toolbox. A read-only Sentry token does not
# hide the MCP's write tools: this allowlist is what keeps the session off them.
INTAKE_MCP_TOOLS = ("get_issue_details", "get_event_stacktrace", "get_issue_breadcrumbs",
                    "get_issue_activity", "get_issue_tag_values")


# The session mounts the runtime home (the Claude login) and holds tokens in its
# env: its file tools are denied both, whatever --restricted already confines.
INTAKE_DENIED = ("Read(//root/.claude/**)", "Edit(//root/.claude/**)", "Read(//proc/**)")


def claude_intake_args(model: str, effort: str, mcp_config: str, server: str) -> list[str]:
    """A headless intake turn: Read, Write and the `server` MCP's read tools.
    Never --safe-mode, which disables MCP servers."""
    allowed = ["Read", "Write", *(f"mcp__{server}__{t}" for t in INTAKE_MCP_TOOLS)]
    return [CLAUDE.cli, '-p', '--model', model, '--restricted', '--strict-mcp-config',
            '--mcp-config', mcp_config, '--setting-sources', '',
            '--tools', 'Read,Write', '--permission-mode', 'dontAsk',
            '--allowedTools', ','.join(allowed),
            '--disallowedTools', ','.join(INTAKE_DENIED), '--no-session-persistence',
            *(['--effort', effort] if effort else [])]


def _claude_text(event: dict) -> str:
    delta = event.get("event", {}).get("delta", {}) if event.get("type") == "stream_event" else {}
    return delta.get("text", "") if delta.get("type") == "text_delta" else ""


def _codex_args(model: str, effort: str, *json: str) -> list[str]:
    return ['exec', '--model', model, '--sandbox', 'read-only',
            '--ephemeral', '--skip-git-repo-check', *json,
            '-c', 'notify=[]', '-c', 'web_search="disabled"',
            *[arg for feature in ('shell_tool', 'unified_exec', 'code_mode', 'code_mode_host',
                                  'apps', 'plugins', 'hooks', 'multi_agent', 'multi_agent_v2')
              for arg in ('--disable', feature)],
            *(['-c', f'model_reasoning_effort="{effort}"'] if effort else []), '-']


def _codex_text(event: dict) -> str:
    item = event.get("item", {}) if event.get("type") == "item.completed" else {}
    return item.get("text", "") if item.get("type") == "agent_message" else ""


CLAUDE = Runtime(
    cli="claude",
    home="claude-home",
    mount="/root/.claude",
    # Without CLAUDE_CONFIG_DIR, Claude Code keeps onboarding/trust state in
    # /root/.claude.json — a SIBLING of the claude-home mount — so every
    # container boots as a fresh install and stalls on the first-run wizard
    # with nobody attached. It moves all of it inside the mounted claude-home.
    home_var="CLAUDE_CONFIG_DIR",
    # The binary is the host's to update (see containers._host_binary), so
    # the in-container auto-updater stays off.
    env=("CLAUDE_CODE_OAUTH_TOKEN", "DISABLE_AUTOUPDATER=1"),
    herdr_agent="claude",
    # auto: the classifier approves routine actions and stops only for
    # genuinely risky ones — the stop then flows into the park/resume path
    # (Stop hook → waitd → Telegram). acceptEdits still asked for every
    # non-edit action, which no one is attached to answer.
    #
    # --remote-control <name>: every box session is reachable from claude.ai
    # / the Claude app, named after its task (task-<repository>-<issue>) so it is
    # identifiable there. Remote Control is interactive-only (the headless -p
    # keepalive cannot and need not use it) and needs the claude-home OAuth
    # login, which the mounted store provides. It is a session-config flag,
    # orthogonal to --resume on the resume path.
    launch_args=lambda name, worktree, model, effort: (
        f"--remote-control {name} --permission-mode auto --model {model}"
        f"{' --effort ' + effort if effort else ''}"),
    # Commander treats a dash-prefixed optional value as a new option unless
    # it is attached with '='. Shell quoting alone cannot make it a value.
    resume_args=lambda session_id: (
        f"--resume{'=' if session_id.startswith('-') else ' '}{shlex.quote(session_id)}"),
    headless_args=lambda prompt, model, effort: (
        f"-p {prompt} --permission-mode auto --model {model}"
        f"{' --effort ' + effort if effort else ''}"),
    auth_file=".credentials.json",
    inspection_args=_claude_args,
    stream_args=lambda model, effort: _claude_args(
        model, effort, ('stream-json', '--include-partial-messages', '--verbose')),
    stream_text=_claude_text,
)

CODEX = Runtime(
    cli="codex",
    home="codex-home",
    mount="/root/.codex",
    home_var="CODEX_HOME",
    env=(),
    herdr_agent="codex",
    # No approval prompts and no sandbox: the container is the isolation
    # layer and nobody is attached to answer. `notify` fires on
    # agent-turn-complete — Codex's Stop hook — running the worktree's own
    # stop-hook.sh (it forwards Codex's thread ID). The trust override
    # pre-empts the first-run trust prompt that would stall an unattended
    # pane; it is an inline table because -c keeps the quotes of a dotted
    # key segment (projects."<wt>".trust_level never matches). Both are
    # per launch because the worktree path is per task.
    # No --remote-control: Codex has no equivalent.
    launch_args=lambda name, worktree, model, effort: (
        f"--model {model}"
        f"{' -c model_reasoning_effort=' + effort if effort else ''}"
        " --dangerously-bypass-approvals-and-sandbox"
        # Each -c value is one shell word; containers refuses a worktree
        # path with a quote or a backslash, which TOML could not carry.
        " -c " + shlex.quote(f'notify=["{worktree}/.agent/stop-hook.sh"]')
        + " -c " + shlex.quote(f'projects={{"{worktree}"={{trust_level="trusted"}}}}')),
    # Clap's '--' ends option parsing, making even '--last' a literal ID.
    resume_args=lambda session_id: (
        f"resume {'-- ' if session_id.startswith('-') else ''}{shlex.quote(session_id)}"),
    # `codex exec`: one turn, no TTY. Same bypass as launch_args (the
    # container is the isolation); exec's default read-only sandbox could
    # not write the caller's output file or reach `gh`. --skip-git-repo-check:
    # the exam session runs in a job dir with no repository, which exec refuses.
    headless_args=lambda prompt, model, effort: (
        f"exec --model {model}"
        f"{' -c model_reasoning_effort=' + effort if effort else ''}"
        f" --dangerously-bypass-approvals-and-sandbox --skip-git-repo-check {prompt}"),
    auth_file="auth.json",
    inspection_args=_codex_args,
    stream_args=lambda model, effort: _codex_args(model, effort, '--json'),
    stream_text=_codex_text,
    # The whole package, not the executable: Codex spawns helpers from next
    # to its real path (code-mode host, rg, bwrap). The session image links
    # /usr/local/bin/codex to /opt/codex/bin/codex.
    package="/opt/codex",
)

RUNTIMES = {"anthropic": CLAUDE, "openai": CODEX}


def check_providers(runtimes: Mapping[str, Runtime],
                    efforts: Mapping[str, tuple[str, ...]]) -> None:
    """Config validation (PROVIDER_EFFORTS) and launching (RUNTIMES) must know
    the same providers, or a config that validates cannot launch."""
    if runtimes.keys() != efforts.keys():
        raise RuntimeError(f"providers differ: runtimes {sorted(runtimes)}, "
                           f"efforts {sorted(efforts)}")


check_providers(RUNTIMES, PROVIDER_EFFORTS)


def runtime_for(model_id: str) -> Runtime:
    provider = split_model_id(model_id)[0]
    if provider not in RUNTIMES:
        raise ValueError(f"no runtime for provider {provider!r} (model {model_id!r}); "
                         f"known: {sorted(RUNTIMES)}")
    return RUNTIMES[provider]
