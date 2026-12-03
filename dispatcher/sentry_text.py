"""The text written about a Sentry issue. Every Sentry string is untrusted:
it goes in one fenced block whose lines all start with `| `, because the
pipeline reads `Base:` and `Blocked by:` lines even inside code fences.
Outside it there are only integers, the marker and a checked permalink."""
from __future__ import annotations

import re

HEADING = "Error data from Sentry (untrusted)"
DIAGNOSIS = "The intake's diagnosis (model output from the data above, unverified)"
MAX_BLOCK = 4096     # bytes, fences included
MAX_TITLE = 100      # characters of the error part of a title
TOP_FRAMES = 5
_PERMALINK = re.compile(r"https://(?:[A-Za-z0-9-]+\.)*sentry\.io(?:/[A-Za-z0-9_./?=&%-]*)?")
_SHORT_ID = re.compile(r"[A-Z0-9_-]+")


def short_name(issue: dict, issue_id: str) -> str:
    """The short id when it is safe in a title, else the numeric id."""
    short = str(issue.get("shortId") or "")
    return short if _SHORT_ID.fullmatch(short) else issue_id


def marker(org: str, issue_id: str) -> str:
    return f"sentry-issue: {org}/{issue_id}"


def _permalink(issue: dict) -> str | None:
    link = str(issue.get("permalink") or "")
    return link if _PERMALINK.fullmatch(link) else None


def facts(issue: dict) -> str:
    """The permalink, when it is a Sentry one, and the counts."""
    link = _permalink(issue)
    lines = [f"Permalink: {link}"] if link else []
    lines += [f"Events: {int(issue.get('count') or 0)}",
              f"Users affected: {int(issue.get('userCount') or 0)}"]
    return "\n".join(lines)


def _clip(value: object, size: int) -> str:
    raw = str(value or "").replace("\0", "").encode(errors="replace")
    return raw[:max(size, 0)].decode(errors="ignore")


def _part(source: dict, key: str) -> dict:
    return source.get(key) or {}


def _exception(event: dict) -> dict:
    """The outermost exception of `event`; {} when it carries none."""
    for entry in event.get("entries") or ():
        if entry.get("type") == "exception":
            values = _part(entry, "data").get("values") or [{}]
            return values[-1]
    return {}


def _frame(frame: dict) -> str:
    # The file first and each part cut on its own: a long function name
    # must not push the file out.
    where, line, function = (_clip(frame.get(key) or "?", size) for key, size in
                             (("filename", 200), ("lineNo", 10), ("function", 100)))
    return f"  at {where}:{line} in {function}"


def _frames(exception: dict) -> list[str]:
    """The top in-app frames, the one that raised first."""
    frames = _part(exception, "stacktrace").get("frames") or []
    own = [f for f in reversed(frames) if f.get("inApp")]
    return [_frame(f) for f in own[:TOP_FRAMES]]


def _first(*values: object) -> str:
    return str(next(filter(None, values), ""))


def _logged(event: dict) -> object:
    """The message of an event logged without an exception."""
    entries = [e for e in event.get("entries") or () if e.get("type") == "message"]
    return _part(entries[0] if entries else {}, "data").get("formatted")


def _error(issue: dict, event: dict) -> tuple[str, str]:
    """The error's type and message; a logged error has only a message,
    which Sentry also keeps as the issue title."""
    exception, metadata = _exception(event), _part(issue, "metadata")
    return (_first(exception.get("type"), metadata.get("type")),
            _first(exception.get("value"), metadata.get("value"), _logged(event),
                   metadata.get("title"), issue.get("title")))


def title(issue: dict, event: dict, short: str) -> str:
    """`<type>: <message> (<short id>)` on one line. GitHub turns no mention in
    a title into a notification or a `#123` into a cross-reference, and no
    pipeline parser reads titles; `@` is broken anyway, as titles are quoted
    into bodies and prompts."""
    text = " ".join(": ".join(filter(None, _error(issue, event))).split())
    text = "".join(c for c in text if c.isprintable()).replace("@", "@\u200b")
    if len(text) > MAX_TITLE:
        text = text[:MAX_TITLE - 1].rstrip() + "\u2026"
    return f"{text or 'Sentry error'} ({short})"


def _data(issue: dict, event: dict) -> str:
    exception = _exception(event)
    kind, message = _error(issue, event)
    fields = (
        ("type", kind, 200),
        ("first release", _part(issue, "firstRelease").get("version"), 200),
        ("culprit", issue.get("culprit"), 200),
        ("message", message, 1500),
    )
    lines = [f"{name}: {_clip(value, size)}" for name, value, size in fields if value]
    return "\n".join(lines + _frames(exception))


def _block(data: str) -> str:
    """`data` quoted in a fence longer than any backtick run in it, cut from
    the end until it fits."""
    inner = "\n".join(f"| {line}" for line in data.splitlines())
    fence = "`" * max([3, *(len(run) + 1 for run in re.findall("`+", inner))])
    block = f"{fence}\n{inner}\n{fence}"
    excess = len(block.encode()) - MAX_BLOCK
    return block if excess <= 0 else _block(_clip(data, len(data.encode()) - excess))


def quoted(issue: dict, event: dict) -> str:
    """Every Sentry string about an issue, in the one untrusted block."""
    return f"{HEADING}\n\n{_block(_data(issue, event))}"


def _grouped(group: list[dict]) -> str:
    """The same-cause issues the intake grouped under this one."""
    if not group:
        return ""
    lines = [f"- {short_name(i, str(i.get('id')))}: {_permalink(i) or 'no permalink'}"
             f" ({int(i.get('count') or 0)} events)" for i in group]
    return "Same cause, grouped by the intake:\n\n" + "\n".join(lines) + "\n\n"


def issue_body(org: str, issue_id: str, issue: dict, event: dict, reason: str = "",
               group: list[dict] = ()) -> str:
    """`reason` is the session's, which read the untrusted data: it is quoted
    like that data."""
    reason = _clip(reason, 1000).strip()
    diagnosis = f"{DIAGNOSIS}\n\n{_block(reason)}\n\n" if reason else ""
    return (f"Filed from Sentry.\n\n{facts(issue)}\n\n{_grouped(list(group))}"
            f"{quoted(issue, event)}\n\n{diagnosis}{marker(org, issue_id)}\n")
