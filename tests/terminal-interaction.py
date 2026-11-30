"""Check a packaged XSH WebView connected to a trusted, saved SSH session.

Requires Python Playwright, a dedicated foreground WebView2 window with no
terminal tabs, and a remote POSIX shell with procps top. The test opens two
tabs for the same session and closes them when done. Remote operations are a
directory listing, top/q, and printf. Reports omit terminal and directory text.
"""
import argparse
import base64
import json
import math
import re
import secrets
import time
from collections import defaultdict
from pathlib import Path
from urllib.parse import urlsplit
from uuid import UUID

from playwright.sync_api import Error as PlaywrightError, expect, sync_playwright


class CheckFailed(Exception):
    pass


def check(condition, message):
    if not condition:
        raise CheckFailed(message)


# Read only the active xterm's public buffer; never export its contents.
FIND_TERMINAL = """() => {
    const element = document.querySelector('.terminal-pane.focused .xterm-host');
    if (!element) return null;
    const handle = Object.keys(element).find(key => key.startsWith('__reactFiber$'));
    for (let fiber = element[handle]; fiber; fiber = fiber.return) {
        for (let hook = fiber.memoizedState; hook; hook = hook.next) {
            const terminal = hook.memoizedState?.current;
            if (terminal?.buffer?.active && typeof terminal.write === 'function') return terminal;
        }
    }
    return null;
}"""

OUTPUT_STATE = """marker => {
    const terminal = (FIND_TERMINAL)();
    if (!terminal) return null;
    const buffer = terminal.buffer.active;
    let matches = 0, tasks = false, columns = false;
    for (let i = 0; i < buffer.length; i++) {
        const line = buffer.getLine(i)?.translateToString(true).trim() || '';
        if (line === marker) matches++;
        if (i >= buffer.viewportY && i < buffer.viewportY + terminal.rows) {
            tasks ||= /^(Tasks|Threads):/.test(line);
            columns ||= line.includes('PID') && line.includes('COMMAND');
        }
    }
    return {matches, top: tasks && columns};
}""".replace("FIND_TERMINAL", FIND_TERMINAL)

CHECK_PROFILE = """async ([id, host]) => {
    const invoke = window.__TAURI_INTERNALS__.invoke;
    const saved = (await invoke('list_sessions')).find(s => s.id === id && s.host === host);
    if (!saved || saved.kind !== 'ssh') return 'Saved SSH session ID and host must match';
    if (saved.startupCommand?.trim() || saved.forwardProfiles?.some(p => p.autoStart)
        || saved.remoteDesktop?.autoStart || saved.terminal?.tmuxSession?.trim()) {
        return 'Use a session without a startup command, auto-start forwarding, desktop, or tmux';
    }
    const trusted = (await invoke('list_known_hosts')).some(k => k.host === host
        && k.port === saved.port && k.publicKey && k.fingerprint);
    return trusted ? null : 'The target SSH host and port must already have a saved fingerprint';
}"""


class NativeIPC:
    """Keep request IDs for the few IPC operations under test. Never log payloads."""

    def __init__(self, page):
        self.cdp = page.context.new_cdp_session(page)
        self.requests = defaultdict(list)
        self.expected_submission = None
        self.exact_submissions = 0
        self.cdp.send("Network.enable", {"maxPostDataSize": 4096})
        self.cdp.on("Network.requestWillBeSent", self.record)

    def record(self, event):
        request = event["request"]
        # WebView2 can preflight ipc.localhost. OPTIONS never invokes Tauri.
        if request["method"] != "POST":
            return
        url = urlsplit(request["url"])
        method = url.path.lstrip("/")
        if url.hostname == "ipc.localhost" and method in (
            "connect_terminal", "disconnect_terminal", "terminal_write",
            "terminal_write_binary",
        ):
            self.requests[method].append(event["requestId"])
            if method == "terminal_write" and self.expected_submission:
                payload = json.loads(request.get("postData", "{}"))
                if (payload.get("connectionId"), payload.get("data")) == self.expected_submission:
                    self.exact_submissions += 1

    def writes(self):
        return sum(len(self.requests[name]) for name in ("terminal_write", "terminal_write_binary"))

    def connection_id(self, page, previous=None):
        deadline = time.monotonic() + 20
        while time.monotonic() < deadline:
            for request in reversed(self.requests["connect_terminal"]):
                try:
                    body = self.cdp.send("Network.getResponseBody", {"requestId": request})
                    raw = base64.b64decode(body["body"]) if body["base64Encoded"] else body["body"]
                    current = str(UUID(json.loads(raw)))
                    if current != previous:
                        return current
                except (PlaywrightError, ValueError, TypeError):
                    continue
            page.wait_for_timeout(50)
        raise CheckFailed("No fresh SSH connection ID was observed")


def percentiles(values):
    ordered = sorted(values)
    return {f"p{p}_ms": round(ordered[math.ceil(p * len(ordered) / 100) - 1], 3)
            for p in (50, 95, 99)}


def printable(marker):
    # Leading space also keeps these probes out of XSH's own command history.
    prefix, suffix = marker.rsplit("_", 1)
    return f" printf '%s_%s\\n' '{prefix}' '{suffix}'"


def exercise(page, args, report):
    page.set_default_timeout(12000)
    tabs = page.locator(".terminal-tab")
    check(tabs.count() == 0, "Use a dedicated XSH window with no open terminal tabs")
    check(page.evaluate("document.visibilityState === 'visible'"), "XSH window must be visible")
    problem = page.evaluate(CHECK_PROFILE, [str(args.session_id), args.host])
    if problem:
        raise CheckFailed(problem)

    sid = str(args.session_id)
    row = page.locator(f'button.session-row[data-session-id="{sid}"]').first
    expect(row).to_have_attribute("title", re.compile("@" + re.escape(args.host) + ":"))
    ipc = NativeIPC(page)
    run_id = secrets.token_hex(7)
    owned = []

    def new_tab():
        count = tabs.count()
        check(count == len(owned), "An unrelated tab appeared in the dedicated window")
        if count:
            row.dblclick()
        else:
            row.click()
        expect(tabs).to_have_count(count + 1)
        current = page.locator(".terminal-tab.active")
        expect(current).to_have_attribute("title", re.compile("@" + re.escape(args.host) + ":"))
        tag = f"{run_id}-{count}"
        current.evaluate("(el, tag) => el.dataset.interactionTest = tag", tag)
        tab = page.locator(f'.terminal-tab[data-interaction-test="{tag}"]')
        owned.append(tab)
        expect(tab.locator(".connection-dot.connected")).to_be_visible(timeout=30000)
        return tab

    def terminal_action(name):
        page.get_by_role("button", name="终端操作", exact=True).click()
        page.get_by_role("menu", name="终端操作").get_by_role("menuitem", name=name, exact=True).click()

    def wait_for_marker(marker):
        page.wait_for_function("m => (" + OUTPUT_STATE + ")(m)?.matches === 1", arg=marker)

    try:
        report["stage"] = "connect"
        first = new_tab()
        old_id = ipc.connection_id(page)

        report["stage"] = "sftp_list"
        with page.expect_response(lambda response: response.request.method == "POST"
                                  and urlsplit(response.url).hostname == "ipc.localhost"
                                  and urlsplit(response.url).path == "/sftp_list_directory") as listing_response:
            page.get_by_role("button", name=re.compile("^SFTP 文件$|^文件$")).filter(visible=True).last.click()
        check(listing_response.value.ok, "SFTP directory listing did not return successfully")
        listing = page.get_by_role("listbox", name="远程文件列表")
        expect(listing).to_be_visible()
        expect(page.get_by_role("button", name="刷新远程目录")).to_be_enabled()
        expect(page.locator(".sftp-workspace [role=alert]")).to_have_count(0)
        report["sftp_visible_entries"] = listing.get_by_role("option").count()
        page.get_by_role("button", name="关闭工具面板").click()

        report["stage"] = "reconnect"
        terminal_action("重新连接")
        current_id = ipc.connection_id(page, old_id)
        expect(first.locator(".connection-dot.connected")).to_be_visible(timeout=30000)
        check(ipc.requests["disconnect_terminal"], "Previous SSH connection was not disconnected")
        report["new_connection_verified"] = True

        report["stage"] = "top_and_shell"
        terminal = page.locator(".terminal-pane.focused .xterm-helper-textarea")
        terminal.focus()
        terminal.press_sequentially(" LC_ALL=C top", delay=2)
        terminal.press("Enter")
        page.wait_for_function("() => (" + OUTPUT_STATE + ")('')?.top")
        terminal.press("q")
        marker = "TUI_RETURN_" + run_id
        terminal.press_sequentially(printable(marker), delay=4)
        terminal.press("Enter")
        wait_for_marker(marker)
        report["top_quit_verified"] = True

        report["stage"] = "local_typing"
        terminal_action("本地命令输入")
        field = page.get_by_role("textbox", name="本地命令草稿")
        expect(field).to_be_focused()
        field.evaluate("""el => {
            const data = el.interactionMetrics = {keys: 0, hidden: 0, inputs: [], frames: []};
            let start;
            el.addEventListener('keydown', e => {
                if (e.key.length === 1) {
                    start = e.timeStamp;
                    data.keys++;
                    if (document.hidden) data.hidden++;
                }
            }, true);
            el.addEventListener('input', () => {
                const keydown = start;
                data.inputs.push(performance.now() - keydown);
                requestAnimationFrame(() => data.frames.push(performance.now() - keydown));
            }, true);
        }""")
        output = "LOCAL_RETURN_" + run_id
        command = printable(output) + " # " + "x" * 135
        ipc.expected_submission = (current_id, command + "\r")
        before = ipc.writes()
        field.press_sequentially(command, delay=8)
        expect(field).to_have_value(command)
        page.wait_for_function("""n => document.querySelector('.local-command-input input')
                               ?.interactionMetrics?.frames.length === n""", arg=len(command))
        metrics = field.evaluate("el => el.interactionMetrics")
        check(metrics["keys"] == len(command) and metrics["hidden"] == 0, "Missing or hidden keystrokes")
        check(ipc.writes() == before and page.evaluate(OUTPUT_STATE, output)["matches"] == 0,
              "Typing sent input to the remote shell before Enter")
        report["typing"] = {"samples": len(command), "pre_enter_writes": 0,
                            "keydown_to_input": percentiles(metrics["inputs"]),
                            "keydown_to_next_raf": percentiles(metrics["frames"])}

        report["stage"] = "submit_and_cancel"
        field.press("Enter")
        wait_for_marker(output)
        expect(field).to_have_value("")
        report["enter_writes"] = ipc.writes() - before
        report["exact_submissions_to_active_pty"] = ipc.exact_submissions
        check(report["enter_writes"] == 1 and ipc.exact_submissions == 1,
              "Enter must send the exact draft and carriage return once to the active SSH connection")
        report["executed_marker_lines"] = 1
        before = ipc.writes()
        field.press_sequentially("unsent-escape")
        field.press("Escape")
        expect(field).to_have_count(0)
        check(ipc.writes() == before, "Escape sent the local draft")
        report["escape_cancelled"] = True

        report["stage"] = "tab_switch"
        terminal_action("本地命令输入")
        field.press_sequentially("unsent-tab-draft")
        new_tab()
        expect(page.locator(".terminal-pane.focused .local-command-input input")).to_have_count(0)
        first.click()
        expect(field).to_have_value("unsent-tab-draft")
        field.press("Escape")
        check(ipc.writes() == before, "Tab switch sent the local draft")
        report["tab_draft_retained_without_send"] = True
    finally:
        # Never close other tabs, accept a host key, or save a selection on behalf of the user.
        try:
            for tab in reversed(owned):
                if tab.count():
                    tab.click()
                    tab.locator(".tab-close").click()
                    expect(tab).to_have_count(0)
            report["test_tabs_closed"] = True
        finally:
            ipc.cdp.detach()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--cdp", required=True, type=int, help="Dedicated XSH WebView2 loopback CDP port")
    parser.add_argument("--host", required=True)
    parser.add_argument("--session-id", required=True, type=UUID)
    parser.add_argument("--output", required=True, type=Path, help="Local JSON results file")
    args = parser.parse_args()
    if not 1 <= args.cdp <= 65535:
        parser.error("CDP port must be between 1 and 65535")
    report = {"stage": "preflight", "passed": False}
    try:
        with sync_playwright() as playwright:
            browser = playwright.chromium.connect_over_cdp(f"http://127.0.0.1:{args.cdp}")
            pages = [page for context in browser.contexts for page in context.pages]
            check(len(pages) == 1 and urlsplit(pages[0].url).hostname == "tauri.localhost",
                  "Use exactly one packaged XSH window on the CDP port")
            exercise(pages[0], args, report)
        report.update(stage="complete", passed=True)
    except Exception as error:
        # Playwright call logs can contain account names, file paths and DOM excerpts.
        report["error"] = str(error) if isinstance(error, CheckFailed) else type(error).__name__
    args.output.parent.mkdir(parents=True, exist_ok=True)
    args.output.write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
    print(json.dumps(report, indent=2))
    return 0 if report["passed"] else 1


if __name__ == "__main__":
    raise SystemExit(main())
