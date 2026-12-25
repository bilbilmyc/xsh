"""Run against Vite: python tests/ui-workflows.py [--url http://127.0.0.1:1420]."""
import argparse
import json
from pathlib import Path
from playwright.sync_api import sync_playwright, expect

parser = argparse.ArgumentParser()
parser.add_argument("--url", default="http://127.0.0.1:1420")
parser.add_argument("--output", default="output/ux-review")
parser.add_argument("--case", action="append", help="Run only the named fixture (repeatable)")
args = parser.parse_args()
out = Path(args.output)
out.mkdir(parents=True, exist_ok=True)
results = []

with sync_playwright() as playwright:
    browser = playwright.chromium.launch(headless=True)

    def run(name, case, verify):
        if args.case and case not in args.case:
            return
        page = browser.new_page(viewport={"width": 1360, "height": 900})
        page.set_default_timeout(5000)
        errors = []
        page.on("pageerror", lambda error: errors.append(str(error)))
        try:
            page.goto(f"{args.url}/tests/workflow-fixture.html?case={case}")
            page.wait_for_load_state("networkidle")
            verify(page)
            assert not errors, errors
            results.append({"name": name, "passed": True})
        except Exception as error:
            results.append({"name": name, "passed": False, "error": str(error)[:900]})
            page.screenshot(path=str(out / f"{case}-failure.png"))
        finally:
            page.close()

    def queued(page):
        expect(page.locator(".rd-pane-header small")).to_contain_text("排队等待连接")
        expect(page.get_by_role("button", name="连接桌面", exact=True)).to_be_disabled()
        assert page.evaluate("window.__qa.connections + window.__qa.desktops") == 0
        page.get_by_role("button", name="分配连接名额").click()
        page.wait_for_function("window.__qa.desktops === 1")

    def disconnect(page):
        expect(page.get_by_role("button", name="断开", exact=True)).to_be_visible()
        page.clock.install()
        page.get_by_role("button", name="断开", exact=True).click()
        page.clock.fast_forward(6500)
        assert page.evaluate("window.__qa.connections") == 1, "manual disconnect restarted SSH"
        expect(page.get_by_role("button", name="重新连接", exact=True)).to_be_enabled()
        page.get_by_role("button", name="重新连接", exact=True).click()
        page.wait_for_function("window.__qa.connections === 2")

    def network_drop(page):
        expect(page.get_by_role("button", name="断开", exact=True)).to_be_visible()
        page.clock.install()
        page.evaluate("window.__qa.drop()")
        page.clock.fast_forward(6500)
        page.wait_for_function("window.__qa.connections === 2")

    def retry_hosts(page):
        expect(page.get_by_text("模拟暂时读取失败", exact=False)).to_be_visible()
        page.get_by_role("button", name="重新读取信任记录").click(timeout=1500)
        expect(page.get_by_text("还没有已信任的服务器。连接并确认指纹后，记录会显示在这里。")).to_be_visible()
        assert page.evaluate("window.__qa.reads") == 2

    def cancel_connecting(page):
        page.get_by_role("button", name="取消连接", exact=True).click()
        expect(page.locator(".rd-pane-header small")).to_contain_text("已断开")
        page.evaluate("window.__qa.finishConnect()")
        page.wait_for_function("window.__qa.disconnects === 1")
        assert page.evaluate("window.__qa.desktops") == 0
        expect(page.locator(".rd-pane-header small")).to_contain_text("已断开")

    def stale_acknowledgement(page):
        expect(page.get_by_role("button", name="断开", exact=True)).to_be_visible()
        page.clock.install()
        page.evaluate("window.__qa.output()")
        page.get_by_role("button", name="断开", exact=True).click()
        page.get_by_role("button", name="重新连接", exact=True).click()
        page.clock.fast_forward(600)
        before = page.evaluate("window.__qa.acknowledgements")
        assert all(item["id"] != "ssh-2" for item in before), "old output acknowledged on the new connection"
        page.evaluate("window.__qa.output()")
        page.clock.fast_forward(600)
        assert page.evaluate("window.__qa.acknowledgements") == before + [{"id": "ssh-2", "bytes": 1024}]

    def block_external_requests(page):
        page.route("**/*", lambda route: route.continue_()
                   if route.request.url.startswith(args.url.rstrip("/") + "/") else route.abort())

    def bundled_fonts(page):
        block_external_requests(page)
        page.reload()

        def expect_loaded(family):
            page.wait_for_function("""family => [...document.fonts].some(face =>
              face.family.replaceAll('"', '') === family && face.status === 'loaded')""", arg=family)

        family = page.get_by_role("combobox", name="界面字体", exact=True)
        ui_preview = page.locator(".font-preview")
        expect_loaded("XSH Noto Sans SC")
        family.select_option(value=family.locator("option").filter(has_text="思源宋体").get_attribute("value"))
        page.get_by_role("slider", name="界面字号").press("End")
        expect_loaded("XSH Noto Serif SC")
        expect(ui_preview).to_have_css("font-size", "18px")
        page.get_by_role("button", name="终端", exact=True).click()
        mono = page.get_by_role("combobox", name="等宽字体", exact=True)
        expect_loaded("XSH JetBrains Mono")
        mono.select_option(value=mono.locator('option[value*="XSH Source Code Pro"]').get_attribute("value"))
        page.get_by_role("slider", name="终端字号").press("Home")
        expect_loaded("XSH Source Code Pro")
        page.get_by_role("button", name="保存并应用").click()
        page.reload()
        expect_loaded("XSH Noto Serif SC")
        expect(ui_preview).to_have_css("font-size", "18px")
        assert "XSH Noto Serif SC" in family.input_value()
        page.get_by_role("button", name="终端", exact=True).click()
        assert "XSH Source Code Pro" in mono.input_value()
        expect(page.get_by_label("终端外观预览")).to_have_css("font-size", "12px")

    def monaco_fonts(page):
        block_external_requests(page)
        page.evaluate("""() => localStorage.setItem('xsh.preferences.v1', JSON.stringify({
            terminalFontFamily: '"Monaco", "SFMono-Regular", Menlo, Consolas, monospace'
        }))""")
        page.reload()
        terminal_settings = page.get_by_role("button", name="终端", exact=True)
        terminal_settings.click()
        mono = page.get_by_role("combobox", name="等宽字体", exact=True)
        expect(mono.locator("option:checked")).to_have_text("Monaco")
        meslo = '"XSH Meslo LG S", "XSH Noto Sans SC", monospace'
        assert mono.input_value() == '"Monaco", ' + meslo

        cdp = page.context.new_cdp_session(page)
        cdp.send("DOM.enable")
        cdp.send("CSS.enable")
        sample_selector = ".terminal-font-preview .success"

        def expect_faces(latin_name, bundled, weight=400, style="normal"):
            # Use the family inherited from the actual settings preview.
            page.locator(sample_selector).evaluate("""async (el, [weight, style]) => {
                el.textContent = 'Q中';
                el.style.fontWeight = weight;
                el.style.fontStyle = style;
                const family = getComputedStyle(el).fontFamily;
                await document.fonts.load(style + ' ' + weight + ' 16px ' + family, el.textContent);
                el.getBoundingClientRect();
            }""", [weight, style])
            root = cdp.send("DOM.getDocument")["root"]["nodeId"]
            node = cdp.send("DOM.querySelector", {"nodeId": root, "selector": sample_selector})["nodeId"]
            faces = cdp.send("CSS.getPlatformFontsForNode", {"nodeId": node})["fonts"]
            assert any(f["postScriptName"] == latin_name and f["isCustomFont"] == bundled for f in faces), (
                f"Expected {latin_name} (bundled={bundled}) at {weight} {style}, got {faces}"
            )
            # Chromium may append a weight suffix for Noto's variable instances.
            assert any(f["postScriptName"].startswith("NotoSansSC") and f["isCustomFont"] for f in faces), (
                f"Expected bundled Noto Sans SC at {weight} {style}, got {faces}"
            )

        has_monaco = page.evaluate("""() => new FontFace('Check Monaco', 'local("Monaco")')
            .load().then(() => true, () => false)""")
        expect_faces("Monaco" if has_monaco else "MesloLGS-Regular", bundled=not has_monaco)

        # Model a missing first family without depending on the host's installed
        # fonts. Keep the rest of the production Monaco stack unchanged.
        absent = '"XSH Regression Missing Monaco",' + mono.input_value().split(",", 1)[1]
        mono.select_option("custom")
        page.get_by_role("textbox", name="自定义字体名称").fill(absent)
        for weight, style, face in [(400, "normal", "Regular"), (700, "normal", "Bold"),
                                    (400, "italic", "Italic"), (700, "italic", "BoldItalic")]:
            expect_faces("MesloLGS-" + face, bundled=True, weight=weight, style=style)

        mono.select_option(meslo)
        page.get_by_role("button", name="保存并应用").click()
        page.reload()
        terminal_settings.click()
        expect(mono).to_have_value(meslo)
        expect_faces("MesloLGS-Regular", bundled=True)

    def themes(page):
        for theme in ["white", "black"]:
            page.locator(f'.theme-choice:has(input[value="{theme}"])').click()
            page.get_by_role("button", name="保存并应用").click()
            page.reload()
            page.wait_for_load_state("networkidle")
            expect(page.locator(f'input[name="xsh-app-theme"][value="{theme}"]')).to_be_checked()
            assert page.evaluate("getComputedStyle(document.documentElement).getPropertyValue('--bg').trim()") == ("#ffffff" if theme == "white" else "#080808")
            page.get_by_role("button", name="终端", exact=True).click()
            palette = "xsh-white-black" if theme == "white" else "xsh-black-white"
            page.locator(f'.terminal-theme-choice:has(input[value="{palette}"])').click()
            expect(page.get_by_label("终端外观预览")).to_have_css("background-color", "rgb(255, 255, 255)" if theme == "white" else "rgb(0, 0, 0)")
            page.locator(".terminal-theme-grid").evaluate("el => { const page = el.closest('.settings-page'); page.scrollTop += el.getBoundingClientRect().top - page.getBoundingClientRect().top - 42; }")
            page.screenshot(path=str(out / f"terminal-{theme}.png"))
            page.get_by_role("button", name="保存并应用").click()
            page.reload()
            page.wait_for_load_state("networkidle")
            page.get_by_role("button", name="终端", exact=True).click()
            expect(page.locator(f'input[name="xsh-terminal-theme"][value="{palette}"]')).to_be_checked()
            for width in [980, 1050, 1360]:
                page.set_viewport_size({"width": width, "height": 900})
                assert page.locator(".settings-modal").evaluate("el => el.scrollWidth <= el.clientWidth + 1"), width
                assert page.locator(".settings-page").evaluate("el => el.scrollWidth <= el.clientWidth + 1"), width
                expect(page.get_by_role("button", name="保存并应用")).to_be_in_viewport()
            page.get_by_role("button", name="外观", exact=True).click()
        page.get_by_role("button", name="终端", exact=True).click()
        for palette, background in [("xsh-soft-black", "rgb(28, 28, 28)"), ("xsh-paper", "rgb(247, 243, 232)")]:
            page.locator(f'.terminal-theme-choice:has(input[value="{palette}"])').click()
            expect(page.get_by_label("终端外观预览")).to_have_css("background-color", background)
        # Radio choices remain accessible by keyboard, independent of pointer input.
        radio = page.locator('input[name="xsh-terminal-theme"][value="xsh-paper"]')
        radio.focus()
        page.keyboard.press("ArrowLeft")
        expect(page.locator('input[name="xsh-terminal-theme"][value="xsh-soft-black"]')).to_be_checked()

    def expect_held_output(page, expected_writes, expected_acks):
        # MessageChannel turns are independent of Playwright's virtual clock.
        # Until the parser callback returns, this pane must not get another slot.
        page.wait_for_function("window.__qa.heldOutputCallbacks.length > 0")
        writes, acks = page.evaluate("[window.__qa.outputWrites, window.__qa.acknowledgements]")
        assert writes == expected_writes, f"unexpected xterm writes before releasing parser credit: {writes}"
        assert acks == expected_acks, f"unexpected output credit before releasing parser callback: {acks}"

    def terminal_flow(page):
        page.wait_for_function("window.__qa.states.includes('connected')")
        assert page.evaluate("window.__qa.connections") == 1, "opening a terminal must start just one SSH transport"
        page.get_by_role("button", name="切换终端可见性").click()
        page.evaluate("window.__qa.holdFirstWrites = 1")
        # Two complete backend credit windows while the terminal is hidden.
        for window in (1, 2):
            page.evaluate(r"""() => {
                const data = new TextEncoder().encode('log output    \r\n'.repeat(4096)).buffer;
                for (let i = 0; i < 32; i++) window.__qa.sendOutput(data);
            }""")
            if window == 1:
                # Idle background SSH may coalesce two 64 KiB backend chunks per turn.
                expect_held_output(page, [128 * 1024], [])
                page.evaluate("window.__qa.heldOutputCallbacks.shift()()")
            page.wait_for_function("total => window.__qa.acknowledgements.at(-1)?.bytes === total", arg=window * 2 * 1024**2)
        writes = page.evaluate("window.__qa.outputWrites")
        assert max(writes) <= 128 * 1024 and sum(writes) == 4 * 1024**2, f"unexpected SSH write sizes: {writes}"
        page.evaluate(r"""window.__qa.sendOutput(new TextEncoder().encode('done DONE undone\r\n').buffer)""")
        page.get_by_role("button", name="切换终端可见性").click()
        page.clock.install()
        page.evaluate("window.dispatchEvent(new CustomEvent('xsh:terminal-action', { detail: { kind: 'find' } }))")
        field = page.get_by_role("textbox", name="查找终端内容")
        field.fill("done")
        count = page.locator(".terminal-search-count")
        expect(count).to_have_text("1/3")
        field.press("Enter")
        expect(count).to_have_text("2/3")
        page.get_by_role("button", name="区分大小写").click()
        expect(count).to_contain_text("/2")
        page.get_by_role("button", name="全词匹配").click()
        expect(count).to_have_text("1/1")
        page.clock.run_for(250)
        assert page.evaluate("window.__qa.clipboardWrites") == 0, "finding text must preserve the clipboard"
        field.fill("")
        expect(count).to_have_text("0/0")

    def queued_terminal(page):
        page.wait_for_function("window.__qa.states.includes('queued')")
        assert page.evaluate("window.__qa.connections") == 0
        page.get_by_role("button", name="分配连接名额").click()
        page.wait_for_function("window.__qa.states.includes('connected')")
        assert page.evaluate("window.__qa.connections") == 1

    def wsl_background(page):
        page.wait_for_function("window.__qa.states.at(-1) === 'connected'")
        visibility = page.get_by_role("button", name="切换终端可见性")
        visibility.click()
        page.evaluate(r"""() => {
            window.__qa.holdFirstWrites = 2;
            const data = new TextEncoder().encode('background log\r\n'.repeat(4096)).buffer;
            for (let i = 0; i < 4; i++) window.__qa.sendOutput(data);
            window.__qa.sendOutput(new TextEncoder().encode('WSL-final-output\r\n').buffer);
        }""")
        chunk = 64 * 1024
        expect_held_output(page, [chunk], [])
        page.evaluate("window.__qa.heldOutputCallbacks.shift()()")
        expect_held_output(page, [chunk, chunk], [{"id": "wsl-1", "bytes": chunk}])
        # Trigger EOF with one callback outstanding and data still queued.
        writes = page.evaluate("""() => {
            const qa = window.__qa;
            qa.exitShell(7);
            qa.heldOutputCallbacks.shift()();
            return qa.outputWrites;
        }""")
        assert writes == [chunk] * 4 + [len("WSL-final-output\r\n")], f"WSL output at EOF: {writes}"
        visibility.click()
        expect(page.get_by_role("button", name="重新打开 WSL")).to_be_visible()
        page.evaluate("window.dispatchEvent(new CustomEvent('xsh:terminal-action', {detail: {kind: 'find'}}))")
        field = page.get_by_role("textbox", name="查找终端内容")
        for marker in ["WSL-final-output", "WSL shell 退出码：7"]:
            field.fill(marker)
            expect(page.locator(".terminal-search-count")).to_have_text("1/1")

    def wsl_terminal(page):
        page.wait_for_function("window.__qa.states.at(-1) === 'connected'")
        assert page.evaluate("navigator.onLine") is False
        startup = page.get_by_text("正在启动 Ubuntu，等待终端输出…", exact=True)
        expect(startup).to_be_visible()
        page.evaluate(r"""window.__qa.sendOutput(new TextEncoder().encode('\x1b[?25h').buffer)""")
        page.wait_for_function("window.__qa.acknowledgements.at(-1)?.bytes === 6")
        expect(startup).to_be_visible()
        terminal = page.locator(".xterm-helper-textarea")
        terminal.focus()
        page.evaluate("window.dispatchEvent(new Event('offline'))")
        page.keyboard.press("Control+c")
        page.wait_for_function(r"""window.__qa.writes.some(w => w.id === 'wsl-1' && w.text === '\x03')""")
        page.evaluate(r"""() => {
            const bytes = new TextEncoder().encode('终端就绪\r\n');
            window.__qa.sendOutput(bytes.slice(0, 1).buffer);
            window.__qa.sendOutput(bytes.slice(1).buffer);
        }""")
        page.wait_for_function("window.__qa.acknowledgements.at(-1)?.bytes === 20")
        expect(startup).to_have_count(0)
        page.evaluate("window.dispatchEvent(new CustomEvent('xsh:terminal-action', {detail: {kind: 'find'}}))")
        field = page.get_by_role("textbox", name="查找终端内容")
        field.fill("终端就绪")
        expect(page.locator(".terminal-search-count")).to_have_text("1/1")
        field.press("Escape")
        page.clock.install()
        page.evaluate("window.__staleWslOutput = window.__qa.sendOutput")
        page.evaluate("window.__qa.exitShell(7)")
        reopen = page.get_by_role("button", name="重新打开 WSL")
        expect(reopen).to_be_visible()
        page.evaluate("""() => {
            Object.defineProperty(navigator, 'onLine', {configurable: true, value: true});
            window.dispatchEvent(new Event('online'));
            document.dispatchEvent(new Event('visibilitychange'));
        }""")
        page.clock.fast_forward(30000)
        assert page.evaluate("window.__qa.states.at(-1)") == "disconnected"
        assert page.evaluate("window.__qa.connections") == 1
        assert not page.evaluate("window.__qa.states.includes('waiting-network')")
        reopen.click()
        page.wait_for_function("window.__qa.connections === 2 && window.__qa.states.at(-1) === 'connected'")
        page.clock.fast_forward(1000)
        expect(startup).to_be_visible()
        page.evaluate("window.__staleWslOutput(new TextEncoder().encode('STALE').buffer)")
        expect(startup).to_be_visible()
        expect(reopen).to_have_count(0)
        terminal.focus()
        page.keyboard.press("x")
        page.wait_for_function("window.__qa.writes.at(-1)?.id === 'wsl-2'")
        page.evaluate("window.__qa.exitShell(0)")
        expect(startup).to_have_count(0)

    def create_session_in_group(page):
        sidebar = page.locator(".session-sidebar")
        editor = page.locator(".session-editor")
        group = editor.get_by_label("所属目录")
        root = sidebar.locator('.group-row[data-xsh-drop-group="first"]')
        nested = sidebar.locator('.group-row[data-xsh-drop-group="nested"]')
        nested.get_by_role("button", name="折叠目录 应用").click()
        nested.click(button="right")
        page.get_by_role("menuitem", name="新建会话", exact=True).click()
        expect(group).to_have_value("nested")
        expect(group.locator("option:checked")).to_have_text("生产 / 华东 / 应用")
        editor.get_by_label("会话名称").fill("应用服务器")
        editor.get_by_label("主机", exact=True).fill("app.example.com")
        editor.get_by_label("用户名", exact=True).fill("qa")
        page.screenshot(path=str(out / "session-group-editor.png"), animations="disabled")
        editor.get_by_role("button", name="交互式验证", exact=True).click()
        editor.get_by_role("button", name="保存会话", exact=True).click()
        saved = sidebar.locator('.group-children[data-xsh-drop-group="nested"] > .session-row')
        expect(saved).to_contain_text("应用服务器")
        nested.hover()
        page.screenshot(path=str(out / "session-group-sidebar.png"), clip={"x": 0, "y": 34, "width": 244, "height": 300})

        root.get_by_role("button", name="新建会话").click()
        expect(group).to_have_value("first")
        editor.get_by_role("button", name="交互式验证", exact=True).click()
        editor.get_by_label("会话类型").select_option("sftp")
        expect(group).to_have_value("first")
        group.select_option("other")
        editor.get_by_label("会话名称").fill("测试文件")
        editor.get_by_label("主机", exact=True).fill("files.example.com")
        editor.get_by_label("用户名", exact=True).fill("qa")
        expect(editor.get_by_role("button", name="交互式验证", exact=True)).to_have_count(0)
        editor.get_by_placeholder("请输入 SFTP 密码").fill("fixture-only")
        editor.get_by_role("button", name="保存会话", exact=True).click()
        expect(sidebar.locator('.group-children[data-xsh-drop-group="other"] > .session-row')).to_contain_text("测试文件")

        root.get_by_title("目录操作").click()
        page.get_by_role("menuitem", name="新建远程桌面（VNC/RDP）").click()
        expect(group).to_have_value("first")
        editor.get_by_label("会话名称").fill("运维桌面")
        editor.get_by_role("button", name="保存会话", exact=True).click()
        expect(sidebar.locator('.group-children[data-xsh-drop-group="first"] > .session-row')).to_contain_text("运维桌面")

        saved.click(button="right")
        page.get_by_role("menu").get_by_role("menuitem", name="编辑", exact=True).click()
        expect(group).to_have_value("nested")

    def session_group_defaults(page):
        sidebar = page.locator(".session-sidebar")
        editor = page.locator(".session-editor")
        group = editor.get_by_label("所属目录")
        sidebar.get_by_role("button", name="在「生产」中新建会话").click()
        expect(group).to_have_value("first")
        editor.get_by_role("button", name="取消", exact=True).click()
        sidebar.locator('[data-session-id="a"]').click(button="right")
        page.get_by_role("menu").get_by_role("menuitem", name="编辑", exact=True).click()
        expect(group).to_have_value("")
        editor.get_by_role("button", name="取消", exact=True).click()
        sidebar.get_by_role("button", name="新建会话", exact=True).click()
        expect(group).to_have_value("")
        editor.get_by_role("button", name="取消", exact=True).click()
        quick = page.get_by_role("combobox", name="快速连接")
        quick.fill("qa@new.example.com:2200")
        quick.press("Enter")
        expect(editor.get_by_label("主机", exact=True)).to_have_value("new.example.com")
        expect(group).to_have_value("")

    def select_sessions_quietly(page):
        sidebar = page.locator(".session-sidebar")
        first = sidebar.locator('[data-session-id="a"]')
        y = first.bounding_box()["y"]
        for session_id in ["a", "b", "c", "b"]:
            sidebar.locator(f'[data-session-id="{session_id}"]').click(modifiers=["Control"])
            expect(page.get_by_role("menu")).to_have_count(0)
            assert first.bounding_box()["y"] == y, "Ctrl selection shifted the list"
            expect(sidebar.locator(".session-batch-toolbar")).to_have_count(0)
        expect(sidebar.locator('.session-row[aria-pressed="true"]')).to_have_count(2)
        first.click(button="right")
        expect(page.get_by_role("menuitem", name="批量编辑选中的 2 个会话")).to_be_visible()
        page.get_by_role("menuitem", name="移动到目录…").click()
        page.get_by_label("目标目录").select_option("nested")
        page.get_by_role("button", name="移动", exact=True).click()
        moved = sidebar.locator('.group-children[data-xsh-drop-group="nested"]')
        expect(moved.locator('.session-row strong')).to_have_text(["a", "c"])
        expect(sidebar.locator('.session-row[aria-pressed="true"]')).to_have_count(0)
        assert page.evaluate("window.__qa.connections") == 0

    def move_session_groups(page):
        sidebar = page.locator(".session-sidebar")
        first = sidebar.locator('.group-row[data-xsh-drop-group="first"]')
        second = sidebar.locator('.group-row[data-xsh-drop-group="second"]')
        nested = sidebar.locator('.group-row[data-xsh-drop-group="nested"]')
        row = sidebar.locator('[data-session-id="a"]')
        row.drag_to(nested)
        second.locator(".group-toggle").click()
        first.locator(".group-toggle").drag_to(second)
        subtree = sidebar.locator('.group-children[data-xsh-drop-group="second"]')
        expect(subtree.locator('.group-row[data-xsh-drop-group="first"]')).to_be_visible()
        expect(subtree.locator('[data-session-id="a"]')).to_be_visible()
        first.locator(".group-toggle").drag_to(nested)
        expect(subtree.locator('[data-session-id="a"]')).to_be_visible()
        first.click(button="right")
        page.get_by_role("menuitem", name="移动目录…").click()
        target = page.get_by_label("目标目录")
        expect(target.locator('option[value="nested"], option[value="region"], option[value="first"]')).to_have_count(0)
        target.select_option("other")
        page.get_by_role("button", name="移动", exact=True).click()
        expect(sidebar.locator('.group-children[data-xsh-drop-group="other"] [data-session-id="a"]')).to_be_visible()
        first.locator(".group-toggle").drag_to(sidebar.locator(".sidebar-footer"))
        expect(subtree.locator('[data-session-id="a"]')).to_have_count(0)
        expect(sidebar.locator('.group-children[data-xsh-drop-group="nested"] [data-session-id="a"]')).to_be_visible()
        saved = page.evaluate("async () => (await (await import('/src/api.ts')).api.listGroups()).find(g => g.id === 'first')")
        assert saved["parentId"] is None and saved["color"] == "#39b8d6" and saved["sortOrder"] == 0
        assert page.evaluate("window.__qa.connections") == 0

    def precise_session_drag(page):
        sidebar = page.locator(".session-sidebar")
        row = sidebar.locator('[data-session-id="a"]')
        other = sidebar.locator('[data-session-id="b"]')
        nested = sidebar.locator('.group-row[data-xsh-drop-group="nested"]')
        other.drag_to(nested)
        row.drag_to(other)
        ungrouped = sidebar.locator('.ungrouped-block [data-session-id="a"]')
        expect(ungrouped).to_be_visible()

        def point_at(locator):
            box = locator.bounding_box()
            page.mouse.move(box["x"] + box["width"] / 2, box["y"] + box["height"] / 2, steps=6)

        point_at(row)
        page.mouse.down()
        point_at(nested)
        expect(sidebar.locator(".group-row.drag-over")).to_have_count(1)
        expect(page.locator(".session-drag-preview")).to_contain_text("生产 / 华东 / 应用")
        page.screenshot(path=str(out / "session-drag.png"), clip={"x": 0, "y": 34, "width": 440, "height": 460})
        point_at(other)
        expect(sidebar.locator(".drag-over")).to_have_count(0)
        expect(page.locator(".session-drag-preview")).not_to_contain_text("生产 / 华东 / 应用")
        point_at(nested)
        page.keyboard.press("Escape")
        page.mouse.up()
        expect(ungrouped).to_be_visible()
        expect(sidebar.locator(".drag-over")).to_have_count(0)
        expect(page.locator(".session-drag-preview")).not_to_be_visible()
        row.drag_to(nested)
        expect(ungrouped).to_have_count(0)
        row.drag_to(sidebar.locator(".ungrouped-title"))
        expect(ungrouped).to_be_visible()
        expect(nested.locator(".group-toggle")).to_have_attribute("aria-expanded", "true")
        nested.locator(".group-toggle").click()
        expect(nested.locator(".group-toggle")).to_have_attribute("aria-expanded", "false")
        assert page.evaluate("window.__qa.connections") == 0

    def session_drag_scroll(page):
        sidebar = page.locator(".session-sidebar")
        tree = sidebar.locator(".session-tree")
        tree.evaluate("node => node.style.maxHeight = '170px'")
        row = sidebar.locator('[data-session-id="d"]')
        row.scroll_into_view_if_needed()
        row.hover()
        page.mouse.down()
        box = tree.bounding_box()
        page.mouse.move(box["x"] + 90, box["y"] + 3, steps=5)
        page.wait_for_function("document.querySelector('.session-tree').scrollTop === 0")
        destination = sidebar.locator('.group-row[data-xsh-drop-group="first"]')
        header = destination.bounding_box()
        page.mouse.move(header["x"] + 90, header["y"] + 12)
        expect(destination).to_have_class("group-row drag-over")
        page.mouse.up()
        expect(sidebar.locator('.group-children[data-xsh-drop-group="first"] [data-session-id="d"]')).to_have_count(1)
        ftp = page.evaluate("async () => (await (await import('/src/api.ts')).api.listSessions()).find(s => s.id === 'd').ftp")
        assert ftp == {"anonymous": True, "passive": True}, "moving a file session lost its FTP profile"

    def consecutive_session_moves(page, drag):
        sidebar = page.locator(".session-sidebar")
        if not drag:
            sidebar.get_by_role("button", name="多选会话").click()
        for batch, destination in [(("a", "b"), "first"), (("c", "d"), "second")]:
            for session_id in batch:
                row = sidebar.locator(f'[data-session-id="{session_id}"]')
                row.click(modifiers=["Control"])
            if drag:
                row.drag_to(sidebar.locator(f'.group-row[data-xsh-drop-group="{destination}"]'))
            else:
                sidebar.get_by_role("combobox", name="批量移动到目录").select_option(destination)
            group = sidebar.locator(f'.group-children[data-xsh-drop-group="{destination}"]')
            for session_id in batch:
                expect(group.locator(f'[data-session-id="{session_id}"]')).to_be_visible()
        for destination in ["first", "second"]:
            expect(sidebar.locator(f'.group-children[data-xsh-drop-group="{destination}"] .session-row')).to_have_count(2)
        expect(sidebar.locator('.session-row[aria-pressed="true"]')).to_have_count(0)

    def retry_session_move(page):
        page.evaluate("""async () => {
            const { api } = await import('/src/api.ts');
            const update = api.updateSession;
            api.updateSession = async (id, draft) => {
                if (id === 'b') {
                    api.updateSession = update;
                    throw new Error('模拟保存失败');
                }
                return update(id, draft);
            };
        }""")
        sidebar = page.locator(".session-sidebar")
        sidebar.get_by_role("button", name="多选会话").click()
        for session_id in ["a", "b", "c"]:
            sidebar.locator(f'[data-session-id="{session_id}"]').click(modifiers=["Control"])
        move = sidebar.get_by_role("combobox", name="批量移动到目录")
        move.select_option("first")
        expect(sidebar.locator('[data-session-id="a"]')).to_have_attribute("aria-pressed", "false")
        expect(sidebar.locator('.ungrouped-block .session-row[aria-pressed="true"]')).to_have_count(2)
        move.select_option("first")
        expect(sidebar.locator('.group-children[data-xsh-drop-group="first"] .session-row')).to_have_count(3)
        expect(sidebar.locator('.session-row[aria-pressed="true"]')).to_have_count(0)

    def ssh_config_import(page):
        assert page.evaluate("window.__config.reads") == 0
        open_config = page.locator(".host-library-header").get_by_role("button", name="从 SSH 配置导入")
        open_config.click()
        modal = page.get_by_role("dialog", name="从 SSH 配置导入")
        reload_config = modal.get_by_role("button", name="重新读取 SSH 配置")
        expect(modal.get_by_role("alert")).to_contain_text("读取权限不足")
        page.evaluate("window.__config.mode = 'missing'")
        reload_config.click()
        expect(modal).to_contain_text("未找到配置文件")
        expect(modal).to_contain_text("C:/Users/fixture/.ssh/config")
        page.evaluate("window.__config.mode = 'available'")
        reload_config.click()
        expect(modal.get_by_role("checkbox", name="manual")).to_be_disabled()
        expect(modal.get_by_role("checkbox", name="blocked")).to_be_disabled()
        builder = modal.get_by_role("checkbox", name="builder")
        expect(builder).to_be_checked()
        expect(modal).to_contain_text("C:/Users/fixture/.ssh/conf.d/build")
        save = modal.get_by_role("button", name="导入选中配置")
        save.click()
        expect(modal).to_have_count(0)
        assert page.evaluate("window.__config.writes") == ["desktop", "builder"]
        page.evaluate("window.__config.hostname = 'new.test'")
        open_config.click()
        expect(builder).not_to_be_checked()
        expect(save).to_be_disabled()
        builder.check()
        save.click()
        expect(modal).to_have_count(0)
        persisted = page.evaluate("async () => (await import('/src/api.ts')).api.listSessions()")
        assert len(persisted) == 4
        desktop = [s for s in persisted if s["name"] == "desktop"]
        assert {s["kind"] for s in desktop} == {"ssh", "remoteDesktop"}
        assert next(s for s in desktop if s["kind"] == "ssh")["authentication"]["type"] == "agent"
        updated = next(s for s in persisted if s["name"] == "builder")
        assert (updated["host"], updated["port"], updated["username"]) == ("new.test", 2202, "ops")
        assert updated["authentication"]["privateKeyPath"].endswith("/id_ops")

    def session_editor_wsl(page):
        page.evaluate("""async () => {
            Object.defineProperty(navigator, 'platform', {configurable: true, value: 'Win32'});
            const {api} = await import('/src/api.ts');
            const stored = new Map(), existing = api.listSessions;
            const trace = window.__editorTrace = {refreshes:0, opened:[], saved:[]};
            api.listSessions = async () => [...stored.values(), ...await existing()];
            api.listWslDistributions = async () => ++trace.refreshes === 1
                ? ['docker-desktop','Ubuntu'] : ['Ubuntu','Debian'];
            api.createSession = async draft => api.updateSession(crypto.randomUUID(), draft);
            api.updateSession = async (id,draft) => {
                const s = {...draft,id,createdAt:'',updatedAt:new Date().toISOString()};
                stored.set(id,s); trace.saved.push(s); return s;
            };
            api.openWslDirectory = async id => {trace.opened.push(id);};
        }""")
        create = page.locator(".session-sidebar .host-create")
        name = page.get_by_role("textbox", name="会话名称", exact=True)
        save = page.get_by_role("button", name="保存会话", exact=True)
        create.click()
        expect(page.get_by_label("会话类型")).to_have_value("ssh")
        name.fill("QA SSH")
        page.get_by_label("主机", exact=True).fill("ssh.example.test")
        page.get_by_label("用户名", exact=True).fill("qa")
        page.get_by_role("button", name="交互式验证", exact=True).click()
        save.click()
        page.wait_for_function("window.__editorTrace.saved[0]?.kind === 'ssh'")
        ssh = page.evaluate("window.__editorTrace.saved[0]")
        assert (ssh["host"], ssh["port"], ssh["username"], ssh["wsl"]) == ("ssh.example.test", 22, "qa", None)
        create.click()
        page.get_by_label("会话类型").select_option("wsl")
        distro = page.get_by_label("WSL 发行版")
        expect(distro).to_have_value("Ubuntu")
        expect(page.get_by_label("SSH 端口")).to_have_count(0)
        page.get_by_role("button", name="刷新发行版").click()
        expect(distro.locator('option[value="Debian"]')).to_have_count(1)
        distro.select_option("Debian")
        page.get_by_label("Linux 用户（可选）").fill("tester")
        directory = page.get_by_label("起始目录（可选）")
        directory.fill("relative")
        save.click()
        expect(page.get_by_text("WSL 起始目录须为 Linux 绝对路径或 ~")).to_be_visible()
        directory.fill("/tmp")
        save.click()
        page.wait_for_function("window.__editorTrace.saved[1]?.kind === 'wsl'")
        saved = page.evaluate("window.__editorTrace.saved[1]")
        assert saved["name"] == "Debian" and saved["initialDirectory"] == "/tmp"
        assert saved["wsl"] == {"distribution": "Debian", "username": "tester"}
        assert (saved["host"], saved["port"], saved["username"], saved["autoReconnect"]) == ("", 0, "", False)
        sidebar_search = page.get_by_placeholder("搜索会话…")
        sidebar_search.fill("Debian")
        row = page.locator(f'.session-sidebar [data-session-id="{saved["id"]}"]').first
        row.click(button="right")
        page.locator(".context-menu").get_by_role("menuitem", name="编辑", exact=True).click()
        expect(distro).to_have_value("Debian")
        expect(directory).to_have_value("/tmp")
        expect(page.get_by_label("Linux 用户（可选）")).to_have_value("tester")
        name.fill("WSL 工作区")
        page.get_by_label("Linux 用户（可选）").fill("")
        save.click()
        page.wait_for_function("window.__editorTrace.saved.length === 3")
        updated = page.evaluate("window.__editorTrace.saved[2]")
        assert updated["id"] == saved["id"] and updated["wsl"]["username"] is None
        sidebar_search.fill("WSL 工作区")
        row.dblclick()
        expect(page.locator(".terminal-tab .connection-dot.connected")).to_have_count(1)
        page.get_by_title("在资源管理器中打开 WSL", exact=True).click()
        assert page.evaluate("window.__editorTrace.opened") == [saved["id"]]
        expect(page.locator(".sftp-panel")).to_have_count(0)

    def file_browser(page):
        remote = page.get_by_role("listbox", name="远程文件列表")
        local = page.get_by_role("listbox", name="本地文件列表")
        address = page.get_by_role("textbox", name="远程路径")
        expect(remote.get_by_role("option")).to_have_count(3)
        remote.press("Home")
        remote.press("Shift+ArrowDown")
        expect(remote.get_by_role("option", selected=True)).to_have_count(2)
        remote.press("Control+f")
        search = page.get_by_role("textbox", name="搜索当前目录")
        expect(search).to_be_focused()
        search.fill(".txt")
        search.press("ArrowDown")
        expect(remote).to_be_focused()
        remote.press("Control+a")
        expect(remote.get_by_role("option", selected=True)).to_have_count(2)
        page.get_by_role("button", name="刷新远程目录").click()
        expect(search).to_have_value(".txt")
        expect(remote.get_by_role("option", selected=True)).to_have_count(2)
        search.press("Escape")
        remote.press("Home")
        remote.press("Enter")
        expect(address).to_have_value("/srv/logs")
        expect(remote).to_be_focused()
        remote.press("Alt+ArrowLeft")
        expect(address).to_have_value("/srv")
        remote.press("Control+l")
        expect(address).to_be_focused()
        address.fill("/missing")
        address.press("Enter")
        expect(page.get_by_role("alert")).to_contain_text("目录不存在")
        page.get_by_role("button", name="前进到下一目录").click()
        expect(address).to_have_value("/srv/logs")
        local.press("Control+a")
        expect(local.get_by_role("option", selected=True)).to_have_count(1)
        expect(local.get_by_role("option", name="link", exact=False)).to_be_disabled()
        expect(page.get_by_role("button", name="上传所选 1")).to_be_enabled()

    run("SFTP keyboard navigation, filtered multiselect and history", "sftp-browser", file_browser)

    def session_tab_layout(page):
        page.set_viewport_size({"width": 1360, "height": 860})
        sidebar = page.locator(".session-sidebar")
        titlebar = page.locator(".workbench-titlebar")
        strip = page.locator(".workbench-commandbar")
        terminal = page.locator(".terminal-column")
        connect = page.get_by_role("combobox", name="快速连接")
        tabs = strip.locator(".terminal-tab")

        def check_alignment():
            header, bar, pane = (item.bounding_box() for item in (titlebar, strip, terminal))
            assert abs(header["y"] + header["height"] - bar["y"]) <= 1, "strip must meet the menu bar"
            assert abs(bar["y"] + bar["height"] - pane["y"]) <= 1, "strip must sit directly above the session"
            assert abs(bar["x"] - pane["x"]) <= 1, "strip and session must have the same left edge"
            if sidebar.is_visible():
                side = sidebar.bounding_box()
                assert abs(side["y"] - bar["y"]) <= 1, "sidebar must start just below the menu bar"
                assert abs(side["x"] + side["width"] - pane["x"]) <= 1
                assert abs(side["y"] + side["height"] - pane["y"] - pane["height"]) <= 1
            else:
                assert pane["x"] == 0
            if tabs.count():
                assert abs(tabs.first.bounding_box()["x"] - pane["x"]) <= 1, "first tab must start at the session edge"

        check_alignment()
        sidebar.locator('.session-row[data-session-id="fixture"]').first.click()
        sidebar.locator('.session-row[data-session-id="api-fixture"]').first.click()
        expect(tabs.locator(".connection-dot.connected")).to_have_count(2)
        expect(strip.locator(".terminal-tab.active")).to_contain_text("api-staging")
        check_alignment()
        idle = connect.bounding_box()["width"]
        connect.fill("web")
        expect(page.get_by_role("listbox", name="快速连接匹配结果")).to_be_visible()
        assert connect.bounding_box()["width"] > idle
        check_alignment()
        tabs.get_by_text("web-staging", exact=True).click()
        expect(strip.locator(".terminal-tab.active")).to_contain_text("web-staging")
        expect(page.get_by_role("listbox", name="快速连接匹配结果")).to_be_hidden()
        connect.press("Escape")

        divider = sidebar.get_by_role("separator")
        width = sidebar.bounding_box()["width"]
        grip = divider.bounding_box()
        x, y = grip["x"] + grip["width"] / 2, grip["y"] + 16
        page.mouse.move(x, y)
        page.mouse.down()
        page.mouse.move(x + 48, y)
        assert sidebar.bounding_box()["width"] == width + 48
        check_alignment()
        page.mouse.up()
        divider.press("ArrowLeft")
        resized = sidebar.bounding_box()["width"]
        assert resized < width + 48
        sidebar.get_by_role("button", name="收起会话侧栏").click()
        expect(sidebar).to_have_count(0)
        check_alignment()
        page.get_by_role("button", name="显示会话管理器").click()
        expect(sidebar).to_be_visible()
        assert sidebar.bounding_box()["width"] == resized
        check_alignment()
        tabs.get_by_text("api-staging", exact=True).click()
        expect(strip.locator(".terminal-tab.active")).to_contain_text("api-staging")
        assert page.evaluate("window.__qa.connections") == 2
        page.evaluate(r"""window.__qa.sendOutput(new TextEncoder().encode('fixture@api-staging:~$ pwd\r\n/home/fixture\r\nfixture@api-staging:~$ ').buffer)""")
        page.wait_for_function("window.__qa.acknowledgements.some(ack => ack.id === 'ssh-2')")
        page.mouse.move(0, 0)
        page.screenshot(path=str(out / "session-tabs.png"), clip={"x": 0, "y": 0, "width": 1360, "height": 290})
        page.set_viewport_size({"width": 980, "height": 640})
        check_alignment()

    run("session tabs align with the pane through resizing, collapsing and quick connect", "sftp-docked", session_tab_layout)

    def docked_files(page):
        page.set_viewport_size({"width": 1360, "height": 860})
        page.locator('.session-row[data-session-id="fixture"]').first.click()
        expect(page.locator(".terminal-tab.active .connection-dot.connected")).to_be_visible()
        bar = page.get_by_role("region", name="快捷命令栏")
        expect(bar.get_by_role("button", name="添加命令")).to_be_visible()
        assert bar.bounding_box()["height"] <= 36
        bar.get_by_role("button", name="添加命令").click()
        editor = page.locator(".quick-command-editor-modal")
        editor.get_by_label("按钮名称").fill("查看目录")
        editor.get_by_label("点击后发送的命令").fill("pwd")
        editor.get_by_role("button", name="保存", exact=True).click()
        saved = bar.get_by_role("button", name="查看目录")
        expect(saved).to_be_visible()
        assert bar.bounding_box()["height"] > 36
        saved.dblclick()
        editor.get_by_role("button", name="移除").click()
        assert bar.bounding_box()["height"] <= 36

        page.get_by_role("button", name="SFTP 文件", exact=True).click()
        panel = page.locator(".sftp-panel")
        listing = panel.get_by_role("listbox", name="远程文件列表")
        expect(listing.get_by_role("option")).to_have_count(14)
        expect(listing.get_by_role("option").last).to_be_in_viewport(ratio=1)
        expect(panel.get_by_role("button", name="修改时间")).to_be_visible()
        row = listing.get_by_role("option", name="deploy.log", exact=False)
        row.click()
        download = panel.get_by_role("button", name="下载 (1)", exact=True)
        download.click()
        dialog = page.get_by_role("dialog", name="确认下载目标")
        expect(dialog).to_contain_text("deploy.log")
        dialog.get_by_role("button", name="取消", exact=True).click()
        expect(row).to_have_attribute("aria-selected", "true")
        expect(panel.get_by_role("button", name="更改本地下载目录")).to_be_visible()

        options = panel.get_by_text("目录选项", exact=True)
        address = panel.get_by_role("textbox", name="远程路径")
        expect(address).to_be_hidden()
        listing.press("Control+l")
        expect(address).to_be_focused()
        expect(address).to_have_value("/srv")
        address.press("Escape")
        expect(address).to_be_hidden()
        expect(options).to_be_focused()
        options.click()
        star = panel.get_by_role("button", name="收藏当前目录")
        star.click()
        expect(star).to_have_attribute("aria-pressed", "true")
        expect(panel.get_by_role("combobox", name="目录书签与最近访问")).to_be_visible()
        options.click()
        splitter = page.get_by_role("separator", name="调整工具面板宽度")
        for _ in range(5):
            splitter.press("ArrowRight")
        expect(panel.get_by_role("button", name="修改时间")).to_be_hidden()
        expect(row).to_be_visible()
        expect(download).to_be_in_viewport(ratio=1)
        splitter.dblclick()
        expect(panel.get_by_role("button", name="修改时间")).to_be_visible()
        panel.get_by_role("button", name="切换本地远程双栏").click()
        expect(panel.get_by_role("listbox", name="本地文件列表")).to_be_visible()
        page.get_by_role("button", name="返回终端").click()
        expect(row).to_have_attribute("aria-selected", "true")
        panel.get_by_role("button", name="关闭文件面板").click()
        expect(panel).to_have_count(0)

    run("docked SFTP density, directory shortcuts, transfer selection and terminal chrome", "sftp-docked", docked_files)
    def top_menus(page):
        bar = page.get_by_role("menubar", name="应用菜单")
        titles = bar.get_by_role("menuitem")
        expect(titles).to_have_text(["文件", "编辑", "查看", "工具", "选项", "窗口", "帮助"])
        expect(page.locator("html")).to_have_attribute("data-theme", "black")
        for width, height in [(980, 640), (1360, 900)]:
            page.set_viewport_size({"width": width, "height": height})
            boxes = [title.bounding_box() for title in titles.all()]
            for left, right in zip(boxes, boxes[1:]):
                assert left["y"] == right["y"] and left["x"] + left["width"] <= right["x"]
            address = page.get_by_role("combobox", name="快速连接")
            address.focus()
            field = page.locator(".quick-connect").bounding_box()
            palette = page.get_by_role("button", name="工作区操作面板").bounding_box()
            assert boxes[-1]["x"] + boxes[-1]["width"] <= field["x"]
            assert field["x"] + field["width"] <= palette["x"]
            assert field["y"] <= boxes[0]["y"] + boxes[0]["height"] / 2 <= field["y"] + field["height"]
            assert field["y"] + field["height"] <= page.locator(".workbench-commandbar").bounding_box()["y"]
            expect(bar.get_by_role("menuitem", name="帮助", exact=True)).to_be_in_viewport()
        file = bar.get_by_role("menuitem", name="文件", exact=True)
        help_title = bar.get_by_role("menuitem", name="帮助", exact=True)
        file.press("End")
        expect(help_title).to_be_focused()
        help_title.press("ArrowDown")
        expect(page.get_by_role("menu", name="帮助").get_by_role("menuitem").first).to_be_focused()
        page.keyboard.press("ArrowRight")
        expect(page.get_by_role("menu", name="文件").get_by_role("menuitem", name="新建会话…", exact=True)).to_be_focused()
        page.keyboard.press("Escape")
        expect(file).to_be_focused()
        expect(page.get_by_role("menu")).to_have_count(0)
        file.click()
        bar.get_by_role("menuitem", name="选项", exact=True).hover()
        options = page.get_by_role("menu", name="选项")
        expect(options.get_by_role("menuitemcheckbox", name="主题：纯黑")).to_be_checked()
        page.locator(".workbench-brand").click()
        expect(options).to_have_count(0)

    def workspace_tools(page):
        page.keyboard.press("Control+Shift+k")
        search = page.get_by_role("combobox", name="搜索操作、标签或会话")
        expect(search).to_be_focused()
        search.fill("archive")
        page.get_by_role("button", name="下一页", exact=True).click()
        expect(page.get_by_role("option")).to_have_count(5)
        expect(page.get_by_role("option").last).to_contain_text("归档主机 85")
        search.fill("archive-unknown")
        search.press("Escape")
        expect(search).to_have_count(0)
        page.get_by_role("button", name="工作区操作面板", exact=True).click()
        search.fill("unmatched-operation")
        expect(page.get_by_text("没有匹配项", exact=False)).to_be_visible()
        search.fill("staging 127.0.")
        expect(page.get_by_role("option")).to_have_count(1)
        search.press("Enter")
        expect(page.locator(".terminal-tab.active .connection-dot.connected")).to_be_visible()
        terminal_input = page.locator(".xterm-helper-textarea")
        terminal_screen = page.locator(".terminal-pane.focused .xterm-screen")
        tools_button = page.get_by_role("button", name="终端操作", exact=True)
        # xterm fits again after the initial cell measurement. Take the baseline
        # once the grid fills the host, allowing room for its scrollbar.
        page.wait_for_function("""() => {
            const host = document.querySelector('.terminal-pane.focused .xterm-host');
            const screen = host?.querySelector('.xterm-screen');
            return host?.clientWidth > 0 && screen?.clientWidth >= host.clientWidth * 0.95;
        }""")
        before_menu = terminal_screen.bounding_box()
        tools_button.click()
        menu = page.get_by_role("menu", name="终端操作")
        expect(menu.get_by_role("menuitem", name="命令建议")).to_be_visible()
        expect(menu.get_by_role("menuitem", name="重新连接")).to_be_visible()
        assert terminal_screen.bounding_box() == before_menu, "opening terminal tools must preserve PTY geometry"
        page.keyboard.press("Escape")
        expect(tools_button).to_be_focused()
        tools_button.click()
        menu.get_by_role("menuitem", name="查找终端内容").click()
        field = page.get_by_role("textbox", name="查找终端内容")
        expect(field).to_be_focused()
        field.press("Escape")
        terminal_input.focus()
        page.keyboard.press("Control+Shift+k")
        search.press("Escape")
        expect(terminal_input).to_be_focused()
        page.keyboard.press("Control+Shift+k")
        search.fill("preferences")
        search.press("Enter")
        page.get_by_role("button", name="取消", exact=True).click()
        expect(terminal_input).to_be_focused()
        page.keyboard.press("Control+Shift+k")
        search.fill("staging")
        expect(page.get_by_role("option")).to_contain_text("切换标签")
        search.press("Enter")
        assert page.evaluate("window.__qa.connections") == 1
        page.keyboard.press("Control+Shift+k")
        search.fill("monitor")
        search.press("Enter")
        expect(page.get_by_text("模拟采样超时", exact=False)).to_be_visible()
        page.get_by_role("button", name="重新采样").click()
        expect(page.get_by_text("1.00 / 2.00 GiB · 50%")).to_be_visible()
        expect(page.get_by_text("/ · 已使用 42%")).to_be_visible()
        separator = page.get_by_role("separator", name="调整工具面板宽度")
        bounds = separator.bounding_box()
        start_x, start_y = bounds["x"] + 3, bounds["y"] + 48
        page.mouse.move(start_x, start_y)
        page.mouse.down()
        page.mouse.move(start_x - 50, start_y, steps=10)
        assert page.evaluate("localStorage.getItem('xsh.right-tool-width.v1')") == "360"
        page.mouse.up()
        expect(separator).to_have_attribute("aria-valuenow", "410")
        page.clock.install()
        page.get_by_role("button", name="关闭工具面板").click()
        page.clock.fast_forward(16000)
        assert page.evaluate("window.__qa.reads") == 2
        page.get_by_role("button", name="左右分屏（新建同主机连接）", exact=True).click()
        expect(page.locator(".terminal-tab .connection-dot.connected")).to_have_count(2)
        divider = page.get_by_role("separator", name="调整终端分屏比例")
        divider.focus()
        divider.press("ArrowLeft")
        expect(divider).to_have_attribute("aria-valuenow", "45")
        page.get_by_role("button", name="上下分屏", exact=True).click()
        expect(divider).to_have_attribute("aria-orientation", "horizontal")
        assert page.evaluate("window.__qa.connections") == 2
        page.keyboard.press("Control+Shift+k")
        search.fill("workspace")
        search.press("Enter")
        page.get_by_placeholder("例如：生产环境巡检").fill("双终端")
        page.get_by_role("button", name="保存当前", exact=True).click()
        expect(page.locator(".workspace-row")).to_contain_text("2 个标签")
        page.reload()
        page.get_by_role("button", name="恢复工作区", exact=True).click()
        page.locator(".workspace-row").get_by_role("button", name="打开", exact=True).click()
        expect(page.locator(".terminal-tab .connection-dot.connected")).to_have_count(2)
        expect(divider).to_have_attribute("aria-orientation", "horizontal")
        assert page.evaluate("window.__qa.connections") == 2

    def numbered_tab_shortcuts(page):
        page.evaluate("""async () => {
            const { api } = await import('/src/api.ts');
            api.terminalWrite = async (id, text) => { window.__qa.writes.push({ id, text }); };
        }""")
        search = page.get_by_placeholder("搜索会话…")
        tabs = page.locator(".terminal-tab")
        terminal = page.locator(".terminal-pane.focused .xterm-helper-textarea")
        for index in range(1, 6):
            name = f"归档主机 {10 + index}"
            search.fill(name)
            page.locator(".session-sidebar .session-row").filter(has_text=name).first.dblclick()
            expect(tabs.locator(".connection-dot.connected")).to_have_count(index)

        expect(terminal).to_be_focused()
        page.keyboard.down("Alt")
        for digit in (1, 2, 3, 4, 5, 1):
            page.keyboard.press(str(digit))
            expect(tabs.nth(digit - 1)).to_have_attribute("aria-pressed", "true")
            expect(terminal).to_be_focused()
        page.keyboard.up("Alt")
        page.keyboard.press("Control+Alt+2")
        expect(tabs.nth(1)).to_have_attribute("aria-pressed", "true")
        expect(terminal).to_be_focused()
        page.keyboard.press("Alt+9")
        expect(tabs.nth(1)).to_have_attribute("aria-pressed", "true")
        assert page.evaluate("window.__qa.writes") == [], "tab shortcuts leaked into the PTY"

        search.press("Alt+3")
        expect(search).to_be_focused()
        page.get_by_role("button", name="设置", exact=True).click()
        page.get_by_role("button", name="快捷键", exact=True).click()
        page.keyboard.press("Alt+4")
        expect(tabs.nth(1)).to_have_attribute("aria-pressed", "true")
        page.locator(".shortcut-mode-field select").select_option("remote-first")
        page.get_by_role("button", name="保存并应用").click()
        terminal.focus()
        page.keyboard.press("Alt+1")
        page.wait_for_function("window.__qa.writes.length > 0")
        assert page.evaluate("window.__qa.writes") == [{"id": "ssh-2", "text": "\x1b1"}]
        expect(tabs.nth(1)).to_have_attribute("aria-pressed", "true")

    def ordered_terminal_input(page):
        page.evaluate("""async () => {
            const {api} = await import('/src/api.ts');
            const open = api.connectTerminal, channels = new Map();
            window.__inputTrace = {writes:[], hold:true,
                drop: id => channels.get(id).onmessage({type:'stateChanged', payload:'disconnected'})};
            api.connectTerminal = async (...args) => {
                const id = await open(...args); channels.set(id,args[3]); return id;
            };
            api.terminalWrite = (id, text) => {
                const trace = window.__inputTrace; trace.writes.push([id,text]);
                if (!trace.hold) return Promise.resolve();
                trace.hold=false;
                return new Promise(resolve => { trace.release=resolve; });
            };
        }""")
        page.get_by_placeholder("搜索会话…").fill("验收主机")
        page.locator(".session-sidebar .session-row").filter(has_text="验收主机").first.dblclick()
        expect(page.locator(".terminal-tab .connection-dot.connected")).to_have_count(1)
        terminal = page.locator(".terminal-pane.focused .xterm-helper-textarea")
        terminal.focus()
        page.keyboard.type("a")
        page.wait_for_function("window.__inputTrace.writes.length === 1")
        long_text = "bc" * 3000
        page.keyboard.insert_text(long_text)
        page.keyboard.press("Enter")
        # Two paints pass the 8 ms coalescing window while the first IPC is blocked.
        page.evaluate("new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))")
        assert page.evaluate("window.__inputTrace.writes") == [["ssh-1", "a"]]
        page.evaluate("window.__inputTrace.release()")
        page.wait_for_function("window.__inputTrace.writes.map(x=>x[1]).join('').endsWith('\\r')")
        assert page.evaluate("window.__inputTrace.writes.map(x=>x[1]).join('')") == "a" + long_text + "\r"
        page.evaluate("window.__inputTrace.hold = true")
        page.keyboard.type("z")
        page.wait_for_function("window.__inputTrace.writes.at(-1)[1] === 'z'")
        page.keyboard.insert_text("OLD" * 2000)
        page.keyboard.press("Enter")
        page.evaluate("window.__inputTrace.drop('ssh-1')")
        page.wait_for_function("window.__qa.connections >= 2")
        expect(page.locator(".terminal-tab .connection-dot.connected")).to_have_count(1)
        terminal.focus()
        page.keyboard.type("n")
        page.wait_for_function("window.__inputTrace.writes.some(x=>x[0] === 'ssh-2' && x[1] === 'n')")
        page.evaluate("window.__inputTrace.release()")
        page.evaluate("new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))")
        writes = page.evaluate("window.__inputTrace.writes")
        assert [data for connection,data in writes if connection=="ssh-2"] == ["n"]
        assert "".join(data for connection,data in writes if connection=="ssh-1") == "a" + long_text + "\rz"

    def local_command_input(page):
        page.evaluate("""async () => {
            const { api } = await import('/src/api.ts');
            const connect = api.connectTerminal;
            const channels = new Map(), writes = [];
            let pending;
            api.connectTerminal = async (...args) => {
                const id = await connect(...args);
                channels.set(id, args[3]);
                return id;
            };
            api.terminalWrite = (id, text) => {
                writes.push([id, text]);
                return new Promise((resolve, reject) => {pending = {resolve, reject};});
            };
            window.__localInput = {
                writes, ack: () => pending.resolve(), fail: () => pending.reject('offline'),
                drop: id => channels.get(id).onmessage({type: 'stateChanged', payload: 'disconnected'}),
            };
        }""")
        def connect(name):
            page.get_by_placeholder("搜索会话…").fill(name)
            page.locator(".session-sidebar .session-row").filter(has_text=name).first.dblclick()
        def open_input():
            page.get_by_role("button", name="终端操作", exact=True).click()
            page.get_by_role("menuitem", name="本地命令输入", exact=True).click()
        def writes():
            return page.evaluate("window.__localInput.writes")
        connect("验收主机")
        expect(page.locator(".terminal-tab .connection-dot.connected")).to_have_count(1)
        open_input()
        field = page.get_by_role("textbox", name="本地命令草稿")
        expect(field).to_be_focused()
        command = r"printf 'xsh-local-test\n'"
        field.press_sequentially(command)
        expect(field).to_have_value(command)
        field.evaluate("""el => el.dispatchEvent(new KeyboardEvent('keydown', {
            key: 'Enter', isComposing: true, bubbles: true, cancelable: true,
        }))""")
        assert writes() == []
        field.press("Enter")
        field.press("Enter")
        assert writes() == [["ssh-1", command + "\r"]]
        # IPC and remote echo are stalled. Editing the next line is entirely local.
        field.fill("next-line")
        field.press("End")
        field.press_sequentially("-now")
        expect(field).to_have_value("next-line-now")
        assert len(writes()) == 1
        page.evaluate("window.__localInput.ack()")
        expect(page.get_by_role("button", name="发送", exact=True)).to_be_enabled()
        expect(field).to_have_value("next-line-now")
        connect("归档主机 11")
        expect(page.locator(".terminal-tab .connection-dot.connected")).to_have_count(2)
        expect(field).to_have_count(0)
        open_input()
        expect(field).to_have_value("")
        field.fill("different-tab")
        field.press("Enter")
        page.evaluate("window.__localInput.fail()")
        expect(page.get_by_role("alert")).to_contain_text("发送未确认")
        expect(field).to_have_value("different-tab")
        assert writes()[-1] == ["ssh-2", "different-tab\r"]
        field.press("Escape")
        expect(page.locator(".terminal-pane.focused .xterm-helper-textarea")).to_be_focused()
        page.locator(".terminal-tab").filter(has_text="验收主机").click()
        expect(field).to_have_value("next-line-now")
        page.evaluate("window.__localInput.drop('ssh-1')")
        expect(field).to_have_count(0)
        expect(page.locator(".terminal-tab .connection-dot.connected")).to_have_count(2, timeout=12000)
        open_input()
        expect(field).to_have_value("")
        assert len(writes()) == 2
        assert "xsh-local-test" not in page.evaluate("JSON.stringify(localStorage)")

    def batch_results(page):
        # Drive the normal tab, confirmation and xterm OSC paths. Only the transport is simulated.
        page.evaluate(r"""async () => {
            const { api } = await import('/src/api.ts');
            const open = api.connectTerminal;
            const channels = new Map();
            const writes = [];
            const output = (id, text) => channels.get(id).onmessage(new TextEncoder().encode(text).buffer);
            api.connectTerminal = async (...args) => {
                const id = await open(...args);
                channels.set(id, args[3]);
                return id;
            };
            window.__batch = { writes, output, summary: '' };
            Object.defineProperty(navigator, 'clipboard', { configurable: true, value: {
                writeText: async text => {window.__batch.summary = text;}
            } });
            api.terminalWrite = async (id, text) => {
                writes.push([id, text]);
                if (id === 'ssh-3') return;
                const exit = id === 'ssh-1' ? 0 : 7;
                output(id, '\x1b]133;C\x07' + 'report-' + id + '\r\n\x1b]133;D;' + exit + '\x07');
            };
        }""")
        search = page.get_by_placeholder("搜索会话…")
        for index, name in enumerate(["验收主机", "归档主机 11", "归档主机 12"], start=1):
            search.fill(name)
            page.locator(".session-sidebar .session-row").filter(has_text=name).first.dblclick()
            expect(page.locator(".terminal-tab .connection-dot.connected")).to_have_count(index)
        page.evaluate(r"""() => {
            for (const id of ['ssh-1','ssh-2']) window.__batch.output(id, '\x1b]133;A\x07$ \x1b]133;B\x07');
        }""")
        page.wait_for_function("['ssh-1','ssh-2'].every(id => window.__qa.acknowledgements.some(a => a.id === id))")
        page.get_by_role("menuitem", name="工具", exact=True).click()
        page.get_by_role("menuitem", name="批量命令…").click()
        page.get_by_placeholder("例如：uname -a").fill("uptime")
        page.get_by_role("button", name="发送到 3 个会话").click()
        page.get_by_role("alertdialog").get_by_role("button", name="发送", exact=True).click()
        cards = page.locator(".batch-command-result")
        good = cards.filter(has_text="验收主机")
        bad = cards.filter(has_text="归档主机 11")
        unknown = cards.filter(has_text="归档主机 12")
        expect(good).to_have_attribute("data-exit", "0")
        expect(bad).to_have_attribute("data-exit", "7")
        expect(good).to_contain_text("report-ssh-1")
        expect(bad).to_contain_text("report-ssh-2")
        expect(unknown).to_contain_text("未知")
        assert unknown.get_attribute("data-exit") is None
        page.get_by_role("button", name="复制结果").click()
        page.wait_for_function("window.__batch.summary.includes('退出码 7') && window.__batch.summary.includes('未知')")
        page.get_by_role("button", name="选中失败会话（1）").click()
        selected = page.locator("label.batch-command-target:has(input:checked)")
        expect(selected).to_have_count(1)
        expect(selected).to_contain_text("归档主机 11")
        expect(page.get_by_role("button", name="发送到 1 个会话")).to_be_visible()
        assert len(page.evaluate("window.__batch.writes")) == 3, "selecting failed targets must not send another command"

    def quick_commands(page):
        bar = page.get_by_role("region", name="快捷命令栏")
        add = bar.get_by_role("button", name="添加命令", exact=True)
        editor = page.locator(".quick-command-editor-modal")
        label = editor.get_by_label("按钮名称")
        command = editor.get_by_label("点击后发送的命令")
        save = editor.get_by_role("button", name="保存", exact=True)
        item = bar.get_by_role("button", name="检查磁盘")

        expect(bar).to_be_in_viewport()
        expect(add).to_be_visible()
        add.click()
        label.fill("检查磁盘")
        command.fill("df")
        save.click()
        item.dblclick()
        expect(command).to_have_value("df")
        command.fill("df -h")
        editor.get_by_label("每次发送前确认").check()
        save.click()
        assert page.evaluate("window.__qa.connections") == 0

        page.reload()
        bar.get_by_role("button", name="展开快捷命令（已保存 1 项）").click()
        expect(item).to_be_in_viewport()
        item.dblclick()
        expect(command).to_have_value("df -h")
        expect(editor.get_by_label("每次发送前确认")).to_be_checked()
        editor.get_by_role("button", name="取消", exact=True).click()
        page.evaluate("""() => {
            const ipc = window.__TAURI_INTERNALS__;
            const invoke = ipc.invoke.bind(ipc);
            window.__qa.terminalWrites = [];
            ipc.invoke = (command, args, ...rest) => {
                if (command === 'terminal_write') window.__qa.terminalWrites.push(args);
                return invoke(command, args, ...rest);
            };
        }""")
        page.get_by_label("会话列表", exact=True).get_by_role("button", name="验收主机").click()
        expect(page.locator(".terminal-tab .connection-dot.connected")).to_be_visible()
        item.click()
        confirm = page.get_by_role("alertdialog")
        expect(confirm).to_contain_text("验收主机")
        expect(confirm).to_contain_text("df -h")
        assert page.evaluate("window.__qa.terminalWrites") == []
        confirm.get_by_role("button", name="发送", exact=True).click()
        page.wait_for_function("window.__qa.terminalWrites.length > 0")
        assert page.evaluate("window.__qa.terminalWrites") == [{"connectionId": "ssh-1", "data": "df -h\r"}]

        item.dblclick()
        editor.get_by_role("button", name="移除", exact=True).click()
        expect(item).to_have_count(0)
        expect(add).to_be_in_viewport()
        bar.get_by_role("button", name="收起快捷命令").click()
        expand = bar.get_by_role("button", name="展开快捷命令")
        expect(expand).to_have_attribute("aria-expanded", "false")
        expect(add).to_be_hidden()
        expand.click()
        expect(add).to_be_in_viewport()
        add.click()
        expect(label).to_have_value("")
        expect(command).to_have_value("")

    run("session creation uses the exact folder and honors manual overrides", "session-moves", create_session_in_group)
    run("folder defaults do not leak to editing, global creation or quick connect", "session-moves", session_group_defaults)
    run("Ctrl clicks leave rows stationary and actions appear on right click", "session-moves", select_sessions_quietly)
    run("folders move with their subtree, reject cycles and return to root", "session-moves", move_session_groups)
    run("only explicit targets accept drops and Escape cancels a drag", "session-moves", precise_session_drag)
    run("edge scrolling reaches offscreen folders and moves preserve FTP settings", "session-moves", session_drag_scroll)
    run("consecutive Ctrl selections move separate batches via dropdown", "session-moves", lambda page: consecutive_session_moves(page, False))
    run("consecutive Ctrl selections move separate batches via drag", "session-moves", lambda page: consecutive_session_moves(page, True))
    run("partial move keeps pending sessions selected for retry", "session-moves", retry_session_move)
    run("Alt+digits switch tabs without sending input unless remote-first is enabled", "workspace-tools", numbered_tab_shortcuts)
    run("PTY writes remain ordered under IPC delay and discard queued input on reconnect", "workspace-tools", ordered_terminal_input)
    run("local command input stays responsive, bound to its connection and sends once", "workspace-tools", local_command_input)
    run("batch output, exit codes, unknown results and explicit retry selection", "workspace-tools", batch_results)
    run("top menus fit desktop widths, support keyboard navigation and default to black", "workspace-tools", top_menus)
    run("quick commands remain available offline, persist and send to the active terminal", "workspace-tools", quick_commands)
    run("workspace palette, Linux resources, single-host split and workspace restore", "workspace-tools", workspace_tools)
    run("queued direct desktop respects connection slots", "queued-direct", queued)
    run("queued SSH desktop respects connection slots", "queued-ssh", queued)
    run("manual disconnect stays disconnected and can reconnect", "disconnect", disconnect)
    run("unexpected disconnect still reconnects", "network-drop", network_drop)
    run("old output credit never leaks into a reconnected transport", "stale-ack", stale_acknowledgement)
    run("background terminal keeps draining and its transcript is searchable", "terminal-flow", terminal_flow)
    run("hidden WSL shares parser time and preserves its final output at exit", "wsl-terminal-flow", wsl_background)
    run("queued terminal connects once when admitted", "queued-terminal-flow", queued_terminal)
    run("WSL opens offline, displays UTF-8, and reopens only on request", "wsl-terminal-flow", wsl_terminal)
    run("SSH config reads on demand, previews include origins and imports only selected aliases", "ssh-config", ssh_config_import)
    run("SSH and WSL session editor persists profiles, refreshes distros and opens WSL files", "workspace-tools", session_editor_wsl)
    run("cancel pending SSH discards late connection result", "cancel-connecting", cancel_connecting)
    run("failed trust-list load can retry without closing settings", "security", retry_hosts)
    run("black/white themes persist, preview and fit desktop widths", "appearance", themes)
    run("bundled UI and terminal fonts load and retain independent sizes", "appearance", bundled_fonts)
    run("Monaco preset, four bundled Meslo faces and offline Chinese fallback", "appearance", monaco_fonts)
    browser.close()

print(json.dumps(results, ensure_ascii=False, indent=2))
(out / "workflow-results.json").write_text(json.dumps(results, ensure_ascii=False, indent=2), encoding="utf-8")
raise SystemExit(0 if results and all(result["passed"] for result in results) else 1)
