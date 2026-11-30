"""Measure a dedicated, packaged XSH WebView with Playwright over loopback CDP.

With no saved session selected the test creates and removes its own local SSH
fixture. With --session-id and --host it uses that exact, already trusted SSH
session; it never accepts a new key for a remote host.
"""
import argparse
import asyncio
import hashlib
import json
import math
import statistics
import tempfile
import time
import uuid
from pathlib import Path

import asyncssh
from playwright.async_api import async_playwright


def distribution(values):
    ordered = sorted(values)
    return {
        "samples": len(ordered),
        "p50_ms": round(statistics.median(ordered), 2),
        "p95_ms": round(ordered[math.ceil(.95 * len(ordered)) - 1], 2),
        "p99_ms": round(ordered[math.ceil(.99 * len(ordered)) - 1], 2),
        "max_ms": round(ordered[-1], 2),
    }


class LocalSSH(asyncssh.SSHServer):
    def __init__(self, public_key):
        self.public_key = public_key

    def public_key_auth_supported(self):
        return True

    def validate_public_key(self, username, key):
        return username == "fixture" and key == self.public_key


async def echo_shell(process):
    process.stdout.write("local fixture $ ")
    line = ""
    try:
        while True:
            try:
                chunk = await process.stdin.read(4096)
            except asyncssh.TerminalSizeChanged:
                continue
            if not chunk:
                break
            for char in chunk:
                if char == "\r" or char == "\n":
                    process.stdout.write("\r\n")
                    if "XSH_BENCH_READY" in line or "XSH_BENCH READY" in line:
                        process.stdout.write("XSH_BENCH_READY\r\n")
                    if line.startswith("digest "):
                        process.stdout.write(hashlib.sha256(line[7:].encode()).hexdigest() + "\r\n")
                    if line.startswith("flood "):
                        parts = line.split()
                        count = int(parts[1])
                        duration = float(parts[2]) if len(parts) == 3 else 0
                        block = ("x" * 62 + "\r\n") * 512
                        started = time.monotonic()
                        blocks = count * 32
                        for index in range(blocks):
                            process.stdout.write(block)
                            await process.stdout.drain()
                            if duration:
                                due = started + duration * (index + 1) / blocks
                                await asyncio.sleep(max(0, due - time.monotonic()))
                        process.stdout.write("XSH_BENCH_DONE\r\n")
                    line = ""
                elif char == "\x03":
                    line = ""
                    process.stdout.write("\r\nlocal fixture $ ")
                else:
                    line += char
                    process.stdout.write(char)
    except (asyncssh.BreakReceived, asyncssh.SignalReceived, asyncssh.ConnectionLost):
        pass
    finally:
        process.exit(0)


async def invoke(page, command, **args):
    return await page.evaluate("([name, args]) => window.__TAURI_INTERNALS__.invoke(name, args)",
                               [command, args])


# Test-only access to xterm's public buffer and onRender event, through the
# component ref. The production app needs no debug hook or keystroke logging.
INSTALL_OBSERVER = """() => {
    const el = document.querySelector('.terminal-pane.focused .xterm');
    const host = el.closest('.xterm-host');
    const field = Object.keys(host).find(k => k.startsWith('__reactFiber$'));
    let terminal;
    for (let fiber = host[field]; fiber && !terminal; fiber = fiber.return) {
        for (let hook = fiber.memoizedState; hook; hook = hook.next) {
            const candidate = hook.memoizedState?.current;
            if (candidate?.element === el && typeof candidate.onRender === 'function') {
                terminal = candidate;
                break;
            }
        }
    }
    if (!terminal) throw new Error('The active xterm ref could not be located');
    window.xshBenchmark?.dispose();
    const buffer = () => terminal.buffer.active;
    const line = y => buffer().getLine(y)?.translateToString(true) || '';
    const last = () => line(buffer().baseY + buffer().cursorY);
    const contains = marker => {
        const end = buffer().baseY + buffer().cursorY;
        for (let y = Math.max(0, end - 8); y <= end; ++y) {
            if (line(y).trim() === marker) return true;
        }
        return false;
    };
    let sample = null;
    const originalWrite = terminal.write;
    terminal.write = function (data, callback) {
        if (sample?.start && !sample.submitted && typeof data === 'string' && data.includes(sample.key)) {
            sample.submitted = performance.now();
        }
        return originalWrite.call(this, data, callback);
    };
    const keydown = e => {
        if (sample && sample.key === e.key && !sample.start) sample.start = performance.now();
    };
    const rendered = terminal.onRender(() => {
        if (sample?.start && last().endsWith(sample.key)) {
            clearTimeout(sample.timer);
            const end = performance.now();
            sample.resolve([end - sample.start, sample.submitted ? end - sample.submitted : null]);
            sample = null;
        }
    });
    window.addEventListener('keydown', keydown, true);
    window.xshBenchmark = {
        contains, arm(key) {
            this.result = new Promise((resolve, reject) => {
                const timer = setTimeout(() => reject(Error('Timed out waiting for remote key echo')), 6000);
                sample = {key, resolve, timer, start: 0};
            });
        },
        dispose() {
            terminal.write = originalWrite;
            rendered.dispose();
            window.removeEventListener('keydown', keydown, true);
            if (sample) clearTimeout(sample.timer);
        }
    };
}"""


async def bench(page, session, local, samples, mib, background, background_seconds=0):
    await page.reload()
    await page.locator(".workbench-titlebar").wait_for()
    search = page.locator(".session-sidebar input").first
    await search.fill(session["host"])
    option = page.locator(f'button[data-session-id="{session["id"]}"]').first
    await option.wait_for(timeout=6000)
    begin = time.perf_counter()
    await option.click()
    try:
        await page.locator(".terminal-tab.active .connection-dot.connected").wait_for(timeout=20000)
    except Exception:
        if local:
            print(await page.evaluate("""() => ({
              dots:[...document.querySelectorAll('.terminal-tab .connection-dot')].map(e=>e.className),
              error:document.querySelector('.connection-error-banner strong, .terminal-pane strong[title]')?.textContent,
              dialog:document.querySelector('.modal-backdrop h2')?.textContent,
              shell:!!document.querySelector('.xterm')})"""))
        raise
    connect_ms = (time.perf_counter() - begin) * 1000
    await page.locator(".terminal-pane.focused .xterm-helper-textarea").focus()
    await page.evaluate(INSTALL_OBSERVER)

    async def send(command):
        await page.keyboard.insert_text(command)
        await page.keyboard.press("Enter")

    async def wait_marker(marker, timeout):
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            if await page.evaluate("marker => xshBenchmark.contains(marker)", marker):
                return
            await asyncio.sleep(.02)
        raise TimeoutError(f"Terminal did not render the expected {marker} line")

    # The readiness marker is assembled by the remote shell, so seeing the
    # typed command cannot be mistaken for successful server output.
    ready = "printf '\\n%s_%s\\n' XSH_BENCH READY"
    # Request unbuffered character echo explicitly. Servers can have
    # different canonical/echo settings when an interactive shell starts.
    await send(ready + "; cat" if local else
               """sh -c 'saved=$(stty -g); trap "stty $saved" EXIT; trap "exit" INT HUP TERM; """
               """stty -echo -icanon min 1 time 0; printf "\\n%s_%s\\n" XSH_BENCH READY; cat'""")
    await wait_marker("XSH_BENCH_READY", 12)
    if background:
        await page.evaluate("window.xshBackgroundBench = []")
        for i in range(background):
            await page.keyboard.press("Control+Shift+d")
            await page.locator(".terminal-tab").nth(i + 1).wait_for()
            await page.locator(".terminal-tab.active .connection-dot.connected").wait_for()
            await page.locator(".terminal-pane.focused .xterm-helper-textarea").focus()
            await page.evaluate(INSTALL_OBSERVER)
            await page.evaluate("xshBackgroundBench.push(xshBenchmark.contains)")
        for i in range(background):
            await page.locator(".terminal-tab").nth(i + 1).click()
            await page.locator(".terminal-pane.focused .xterm-helper-textarea").focus()
            await send(f"flood {mib} {background_seconds}")
        await page.locator(".terminal-tab").first.click()
        await page.locator(".terminal-pane.focused .xterm-helper-textarea").focus()
        await page.evaluate(INSTALL_OBSERVER)
    initial_memory = await page.evaluate("performance.memory?.usedJSHeapSize ?? null")
    latency = []
    paint = []
    during_load = []
    for n in range(samples):
        if n and n % 24 == 0:
            await page.keyboard.press("Enter")
            await page.wait_for_timeout(100)
        key = chr(ord("a") + n % 23)
        await page.evaluate("key => xshBenchmark.arm(key)", key)
        await page.keyboard.press(key)
        try:
            full, after_submit = await page.evaluate("xshBenchmark.result")
            latency.append(full)
            if background and await page.evaluate("xshBackgroundBench.some(has => !has('XSH_BENCH_DONE'))"):
                during_load.append(full)
            if after_submit is not None:
                paint.append(after_submit)
        except Exception as error:
            raise RuntimeError(f"Remote echo was not rendered for sample {n + 1}/{samples}") from error
        await page.wait_for_timeout(15 + (n % 5) * 7)
    await page.keyboard.press("Control+c")
    await page.wait_for_timeout(200)
    pasted = "Unicode输入及标点_aZ09-" * 50
    checksum = hashlib.sha256(pasted.encode()).hexdigest()
    await send("digest " + pasted if local else f"printf %s '{pasted}' | sha256sum | cut -d' ' -f1")
    await wait_marker(checksum, 15)
    burst = "aB0z09x7" * 64 if local else ""
    if burst:
        await page.keyboard.insert_text("digest ")
        await page.keyboard.type(burst, delay=0)
        await page.keyboard.press("Enter")
        await wait_marker(hashlib.sha256(burst.encode()).hexdigest(), 15)
    if background:
        deadline = time.monotonic() + 120
        while not await page.evaluate("xshBackgroundBench.every(has => has('XSH_BENCH_DONE'))"):
            if time.monotonic() >= deadline:
                raise TimeoutError("Background terminals did not drain their SSH output")
            await asyncio.sleep(.05)

    # Real VM output stays bounded and entirely in the PTY. No disk writes.
    command = f"flood {mib}" if local else (
        "LC_ALL=C awk 'BEGIN {for(i=0;i<" + str(mib * 16384) +
        ";i++) print \"" + "x" * 62 + "\"}'; printf '\\n%s_%s\\n' XSH_BENCH DONE"
    )
    before = time.perf_counter()
    await send(command)
    await wait_marker("XSH_BENCH_DONE", 120)
    elapsed = time.perf_counter() - before
    final_memory = await page.evaluate("performance.memory?.usedJSHeapSize ?? null")
    await page.evaluate("xshBenchmark.dispose()")
    return {"connect_ms": round(connect_ms, 1), "keydown_to_xterm_render": distribution(latency),
            "xterm_write_to_render": distribution(paint) if paint else None,
            "background_tabs": background, "background_mib": background * mib,
            "keydown_while_background_running": distribution(during_load) if during_load else None,
            "utf8_paste_verified_bytes": len(pasted.encode()),
            "rapid_typed_ascii_verified_bytes": len(burst),
            "webview_js_heap_samples_bytes": [initial_memory, final_memory],
            "stream_mib": mib, "stream_seconds": round(elapsed, 3),
            "render_mib_per_second": round(mib / elapsed, 2)}


async def run(args):
    async with async_playwright() as playwright:
        browser = await playwright.chromium.connect_over_cdp(f"http://127.0.0.1:{args.cdp}")
        pages = [p for ctx in browser.contexts for p in ctx.pages if "tauri.localhost" in p.url]
        if len(pages) != 1:
            raise ValueError("Expected one dedicated XSH window")
        page = pages[0]
        await page.bring_to_front()
        if await page.locator(".terminal-tab").count():
            raise ValueError("Use a dedicated test window without other open connections")
        if args.session_id:
            sid = str(uuid.UUID(args.session_id))
            session = await page.evaluate("""async ([id, host]) => {
                const all = await window.__TAURI_INTERNALS__.invoke('list_sessions');
                const s = all.find(v => v.id === id && v.host === host && v.kind === 'ssh');
                if (!s || s.startupCommand || s.forwardProfiles?.some(v => v.autoStart) ||
                    s.remoteDesktop?.autoStart || s.terminal?.tmuxSession?.trim()) return null;
                const known = await window.__TAURI_INTERNALS__.invoke('list_known_hosts');
                if (!known.some(k => k.host === host && k.port === s.port && k.publicKey && k.fingerprint)) return null;
                return {id:s.id, host:s.host, port:s.port, name:s.name};
            }""", [sid, args.host])
            if not session:
                raise ValueError("Use a matching saved, trusted SSH session without startup actions")
            try:
                return await bench(page, session, False, args.samples, args.mib, 0)
            finally:
                await close_test_tabs(page)
        with tempfile.TemporaryDirectory(prefix="xsh-ssh-bench-") as tmp:
            key = asyncssh.generate_private_key("ssh-ed25519")
            client_key = asyncssh.generate_private_key("ssh-ed25519")
            keyfile = Path(tmp) / "fixture_key"
            client_key.write_private_key(keyfile)
            server = await asyncssh.create_server(lambda: LocalSSH(client_key.convert_to_public()),
                "127.0.0.1", 0, server_host_keys=[key], line_editor=False, process_factory=echo_shell)
            sid = None
            trusted = False
            port = server.get_port()
            try:
                if await page.evaluate("""async port => (await window.__TAURI_INTERNALS__.invoke('list_known_hosts'))
                      .some(h => h.host === '127.0.0.1' && h.port === port)""", port):
                    raise ValueError("Loopback port already has a saved host; choose a fresh port")
                session = await invoke(page, "create_session", draft={
                    "name": "XSH bench " + uuid.uuid4().hex[:8], "host": "127.0.0.1",
                    "port": port, "username": "fixture", "authentication": {
                        "type": "privateKey", "privateKeyPath": str(keyfile)}})
                sid = session["id"]
                await invoke(page, "trust_session_host_key", sessionId=sid, approval={
                    "role": "target", "host": "127.0.0.1", "port": port, "keyType": "ssh-ed25519",
                    "fingerprint": key.get_fingerprint(), "publicKey": key.export_public_key().decode().strip()})
                trusted = True
                result = await bench(page, session, True, args.samples, args.mib, args.background,
                                     args.background_seconds)
                if args.reconnects:
                    times = []
                    heap = []
                    probe = await page.context.new_cdp_session(page)
                    async def idle_heap(turn):
                        await probe.send("HeapProfiler.collectGarbage")
                        usage = await probe.send("Runtime.getHeapUsage")
                        heap.append({"closed_cycles": turn, "used_bytes": int(usage["usedSize"])})
                    try:
                        await page.evaluate("delete window.xshBackgroundBench; delete window.xshBenchmark")
                        await close_test_tabs(page)
                        await idle_heap(0)
                        for turn in range(1, args.reconnects + 1):
                            start = time.perf_counter()
                            await page.locator(f'button[data-session-id="{sid}"]').first.click()
                            await page.locator(".terminal-tab.active .connection-dot.connected").wait_for()
                            await page.locator(".terminal-pane.focused .xterm-helper-textarea").focus()
                            await page.evaluate(INSTALL_OBSERVER)
                            payload = f"connection turn {turn}"
                            await page.keyboard.insert_text("digest " + payload)
                            await page.keyboard.press("Enter")
                            await page.wait_for_function("marker => xshBenchmark.contains(marker)",
                                arg=hashlib.sha256(payload.encode()).hexdigest(), timeout=6000)
                            times.append((time.perf_counter() - start) * 1000)
                            await page.evaluate("xshBenchmark.dispose(); delete window.xshBenchmark")
                            await close_test_tabs(page)
                            if turn % 5 == 0 or turn == args.reconnects:
                                await idle_heap(turn)
                    finally:
                        await probe.detach()
                    result["reopen_to_verified_ssh_output"] = distribution(times)
                    result["idle_webview_js_heap_after_gc"] = heap
                return result
            finally:
                # Explicit disconnect ensures the test cannot reconnect after
                # removing only its own temporary session and host key.
                if sid:
                    await close_test_tabs(page)
                    await invoke(page, "delete_session", id=sid)
                if trusted:
                    await invoke(page, "delete_known_host", host="127.0.0.1", port=port)
                await page.reload()
                server.close()
                await server.wait_closed()


async def close_test_tabs(page):
    while await page.locator(".terminal-tab").count():
        close = page.locator(".terminal-tab.active .tab-close")
        await close.click()
        await page.wait_for_timeout(100)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--cdp", required=True, type=int)
    parser.add_argument("--samples", type=int, default=100)
    parser.add_argument("--mib", type=int, default=8)
    parser.add_argument("--session-id")
    parser.add_argument("--host")
    parser.add_argument("--background", type=int, choices=range(0, 4), default=0)
    parser.add_argument("--background-seconds", type=int, choices=range(0, 91), default=0,
                        metavar="0-90", help="Spread each loopback background stream over this duration")
    parser.add_argument("--reconnects", type=int, choices=range(0, 31), default=0, metavar="0-30",
                        help="Close and reopen the loopback session, checking fresh output each time")
    options = parser.parse_args()
    if options.session_id and (options.background or options.reconnects):
        parser.error("Parallel output and repeated connection loads run only on the loopback fixture")
    if bool(options.session_id) != bool(options.host) or not (1 <= options.samples <= 2000 and 1 <= options.mib <= 64):
        parser.error("Specify both --session-id and --host for a real VM; use 1–2000 samples and 1–64 MiB")
    print(json.dumps(asyncio.run(run(options)), indent=2))
