"""Exercise FTP checkpoint recovery in a dedicated XSH build with an empty profile.

uv run --with playwright --with pyftpdlib python tests/ftp-resume.py --cdp PORT
"""
import argparse
import asyncio
import hashlib
import logging
import os
import tempfile
import threading
from pathlib import Path

from playwright.async_api import async_playwright
from pyftpdlib.authorizers import DummyAuthorizer
from pyftpdlib.handlers import FTPHandler
from pyftpdlib.log import config_logging
from pyftpdlib.servers import FTPServer


async def verify(page, root):
    async def invoke(name, **args):
        return await page.evaluate("([n,a]) => window.__TAURI_INTERNALS__.invoke(n,a)", [name, args])

    assert not await invoke("list_sessions") and not await page.locator(".terminal-tab").count()
    remote = root / "remote"
    remote.mkdir()
    payload = os.urandom(4 * 1024 * 1024)
    digest = hashlib.sha256(payload).digest()
    source = root / "upload.bin"
    source.write_bytes(payload)
    (remote / "download.bin").write_bytes(payload)
    rest_offsets = []
    appended = []

    class Fixture(FTPHandler):
        rest_mode = "accepted"
        reject_retr = False

        def ftp_REST(self, line):
            rest_offsets.append(int(line))
            if self.rest_mode == "accepted":
                return super().ftp_REST(line)
            if self.rest_mode == "ignored":
                self.respond("350 Restart accepted")
            else:
                self.respond("502 REST unavailable")

        def ftp_RETR(self, path):
            if self.reject_retr:
                self.respond("550 File unavailable")
            else:
                return super().ftp_RETR(path)

        def ftp_APPE(self, path):
            appended.append(Path(path).name)
            if Path(path).name == "store.bin.xsh-part":
                self.respond("502 APPE unavailable")
            else:
                return super().ftp_APPE(path)

    Fixture.authorizer = DummyAuthorizer()
    Fixture.authorizer.add_anonymous(str(remote), perm="elradfmw")
    config_logging(level=logging.ERROR)
    server = FTPServer(("127.0.0.1", 0), Fixture)
    worker = threading.Thread(target=server.serve_forever, kwargs={"timeout": .05, "handle_exit": False}, daemon=True)
    worker.start()
    session = None
    policy = {"globalConcurrency": 4, "perHostConcurrency": 2,
              "uploadLimitBytesPerSecond": 0, "downloadLimitBytesPerSecond": 0}

    async def transfer(direction, local, name, cancel_after=0):
        auth_cb = await page.evaluate("() => window.__TAURI_INTERNALS__.transformCallback(()=>{})")
        try:
            response = await invoke("connect_sftp", sessionId=session["id"], terminalConnectionId=None,
                                    onAuth=f"__CHANNEL__:{auth_cb}")
            cid = response["connectionId"]
        finally:
            await page.evaluate("id => window.__TAURI_INTERNALS__.unregisterCallback(id)", auth_cb)
        try:
            args = {"connectionId": cid, "localPath": str(local), "remotePath": "/" + name, "overwrite": False}
            async with asyncio.timeout(15):
                return await page.evaluate("""async ([method, args, cancelAfter]) => {
                    const api = window.__TAURI_INTERNALS__;
                    let resolve, reject;
                    const done = new Promise((r,j) => {resolve=r; reject=j;});
                    const cb = api.transformCallback(({message: e}) => {
                        if (!e) return;
                        if (cancelAfter && e.transferredBytes >= cancelAfter && e.status === 'running') {
                            cancelAfter = 0;
                            api.invoke('cancel_transfer',{transferId:e.transferId}).catch(reject);
                        }
                        if (['completed','failed','cancelled'].includes(e.status)) resolve(e);
                    });
                    try {
                        await api.invoke('sftp_'+method,{...args,onEvent:'__CHANNEL__:'+cb});
                        return await done;
                    } finally {api.unregisterCallback(cb);}
                }""", [direction, args, cancel_after])
        finally:
            await invoke("disconnect_sftp", connectionId=cid)

    try:
        session = await invoke("create_session", draft={"kind": "ftp", "name": "FTP resume fixture",
            "host": "127.0.0.1", "port": server.socket.getsockname()[1], "username": "anonymous",
            "authentication": {"type": "password", "credentialRef": None}, "ftp": {"anonymous": True}})
        for mode in ["accepted", "unsupported", "ignored"]:
            Fixture.rest_mode = mode
            target = root / f"download-{mode}.bin"
            await invoke("configure_sftp_transfers", policy={**policy, "downloadLimitBytesPerSecond": 512 * 1024})
            stopped = await transfer("download", target, "download.bin", 64 * 1024)
            assert stopped["status"] == "cancelled", stopped
            checkpoint = Path(str(target) + ".xsh-part")
            part = checkpoint.read_bytes()
            assert 0 < len(part) < len(payload) and part == payload[:len(part)]
            await invoke("configure_sftp_transfers", policy=policy)
            if mode == "unsupported":
                Fixture.reject_retr = True
                failed = await transfer("download", target, "download.bin")
                assert failed["status"] == "failed" and not target.exists(), failed
                assert checkpoint.read_bytes() == part
                Fixture.reject_retr = False
            rest_offsets.clear()
            finished = await transfer("download", target, "download.bin")
            assert rest_offsets == [len(part)]
            if mode == "ignored":
                assert finished["status"] == "failed" and not target.exists(), finished
                assert checkpoint.stat().st_size == 0
                finished = await transfer("download", target, "download.bin")
            assert finished["status"] == "completed", finished
            assert hashlib.sha256(target.read_bytes()).digest() == digest
            print(f"download: REST {mode}, SHA-256 matched")

        for name, same in [("append.bin", True), ("store.bin", True), ("changed.bin", False)]:
            partial = payload[:2 * 1024 * 1024]
            (remote / (name + ".xsh-part")).write_bytes(partial if same else bytes(len(partial)))
            appended.clear()
            finished = await transfer("upload", source, name)
            assert finished["status"] == "completed", finished
            assert appended == ([name + ".xsh-part"] if same else [])
            assert hashlib.sha256((remote / name).read_bytes()).digest() == digest
            print(f"upload: {name}, SHA-256 matched")
    finally:
        try:
            await invoke("configure_sftp_transfers", policy=policy)
            if session:
                await invoke("delete_session", id=session["id"])
        finally:
            server.close_all()
            worker.join(timeout=2)


async def main(port):
    async with async_playwright() as pw:
        browser = await pw.chromium.connect_over_cdp(f"http://127.0.0.1:{port}")
        page, = [p for c in browser.contexts for p in c.pages if "tauri.localhost" in p.url]
        with tempfile.TemporaryDirectory(prefix="xsh-ftp-resume-") as tmp:
            await verify(page, Path(tmp))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--cdp", type=int, required=True)
    asyncio.run(main(parser.parse_args().cdp))
