"""Sentry REST, organization-level routes only: the ones without an
organization are deprecated."""
from __future__ import annotations

import json
import re
import time
import urllib.error
import urllib.request
from urllib.parse import quote, urlencode

BASE_URL = "https://sentry.io"
TIMEOUT = 30
SPACING = 0.2        # seconds before every request
RETRIES = 4          # of a 429, so five requests in all
MAX_WAIT = 60.0
_NEXT = re.compile(r'rel="next"; results="true"; cursor="([^"]+)"')


class SentryError(Exception):
    def __init__(self, message: str, status: int | None = None):
        super().__init__(message)
        self.status = status


def _wait(headers) -> float:
    try:
        return min(max(float(headers.get("Retry-After")), 0.0), MAX_WAIT)
    except (TypeError, ValueError):
        return 1.0


def _refused(method: str, error: urllib.error.HTTPError) -> SentryError:
    return SentryError(f"Sentry {method} answered {error.code}", error.code)


def read_issue(client, org: str, issue_id: str) -> dict:
    """The issue. One merged into another is missing too: Sentry answers its
    id with the surviving issue, which this id's verdict is not about."""
    issue = client.issue(org, issue_id)
    if str(issue.get("id")) != issue_id:
        raise SentryError(f"{issue_id} was merged into another issue", 404)
    return issue


def find_issue(client, org: str, issue_id: str) -> dict:
    """`read_issue`, {} for a missing issue."""
    return _or_empty(lambda: read_issue(client, org, issue_id))


def find_event(client, org: str, issue_id: str) -> dict:
    """The latest event, {} when none is left: an issue outlives its events."""
    return _or_empty(lambda: client.latest_event(org, issue_id))


def _or_empty(read) -> dict:
    try:
        return read()
    except SentryError as e:
        if e.status != 404:
            raise
        return {}


class SentryClient:
    def __init__(self, token: str, base_url: str = BASE_URL, sleep=time.sleep):
        self._token, self._base, self._sleep = token, base_url.rstrip("/"), sleep

    def _send(self, method: str, url: str, body: dict | None):
        """(parsed body, headers) of one request, retrying a 429."""
        data = None if body is None else json.dumps(body).encode()
        request = urllib.request.Request(url, data=data, method=method,
                                         headers={"Content-Type": "application/json"})
        # Unredirected: the token never follows a redirect to another host.
        request.add_unredirected_header("Authorization", f"Bearer {self._token}")
        for _ in range(RETRIES):
            try:
                return self._once(request)
            except urllib.error.HTTPError as e:
                if e.code != 429:
                    raise _refused(method, e) from None
                self._sleep(_wait(e.headers))
        try:
            return self._once(request)
        except urllib.error.HTTPError as e:
            raise _refused(method, e) from None

    def _once(self, request: urllib.request.Request):
        self._sleep(SPACING)
        try:
            with urllib.request.urlopen(request, timeout=TIMEOUT) as response:
                return json.loads(response.read() or b"{}"), response.headers
        except urllib.error.HTTPError:
            raise
        except (OSError, ValueError) as e:
            raise SentryError(
                f"Sentry {request.get_method()} failed: {type(e).__name__}") from None

    def _url(self, org: str, path: str, params: dict | None = None) -> str:
        url = f"{self._base}/api/0/organizations/{quote(org, safe='')}/{path}"
        return f"{url}?{urlencode(params)}" if params else url

    def _pages(self, org: str, path: str, params: dict) -> list:
        """Every page. Only the cursor is taken from the Link header, so the
        token is only ever sent to the configured host."""
        found: list = []
        cursor: dict = {}
        while True:
            page, headers = self._send("GET", self._url(org, path, {**params, **cursor}), None)
            found += page
            more = _NEXT.search(headers.get("Link") or "")
            if more is None:
                return found
            cursor = {"cursor": more.group(1)}

    def _issue(self, org: str, issue_id: str, method: str = "GET", path: str = "",
               body: dict | None = None, params: dict | None = None):
        url = self._url(org, f"issues/{quote(issue_id, safe='')}/{path}", params)
        return self._send(method, url, body)[0]

    def list_issues(self, org: str, project: str) -> list[dict]:
        return self._pages(org, "issues/", {
            "project": project, "query": "is:unresolved is:for_review",
            "sort": "freq", "statsPeriod": "14d", "expand": "inbox"})

    def issue(self, org: str, issue_id: str) -> dict:
        return self._issue(org, issue_id, params={"expand": "inbox"})

    def latest_event(self, org: str, issue_id: str) -> dict:
        return self._issue(org, issue_id, path="events/latest/")

    def notes(self, org: str, issue_id: str) -> list[dict]:
        return self._pages(org, f"issues/{quote(issue_id, safe='')}/comments/", {})

    def add_note(self, org: str, issue_id: str, text: str) -> None:
        self._issue(org, issue_id, "POST", "comments/", {"text": text})

    def mark_reviewed(self, org: str, issue_id: str) -> None:
        self._issue(org, issue_id, "PUT", body={"inbox": False})

    def archive(self, org: str, issue_id: str) -> None:
        # Without the substatus the issue would be archived forever.
        self._issue(org, issue_id, "PUT", body={
            "status": "ignored", "substatus": "archived_until_escalating"})
