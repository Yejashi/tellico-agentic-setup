---
name: tellico-frontend
description: "Load when building, changing or debugging a web page or web app UI, to run it, check it in a headless browser (screenshot, rendered DOM, console errors, interactions) and verify layout and accessibility."
---

# Checking a web UI

Reading the source does not show you the page. Run it, load it in a headless browser, and check what actually renders, what the console says and what a click does.

Scratch files (logs, pid files, probes, screenshots) go in your session's own directory, so they never collide with another agent's: begin a shell command that uses it with `D=/tmp/opencode/$OPENCODE_SESSION_ID; mkdir -p $D;`. The read tool does not expand variables; `echo $D` prints the full path.

1. **Find out how the project runs.** [shell: jq .scripts package.json] shows the dev, build, preview and test commands; the lockfile tells you the package manager (`package-lock.json` means npm, `pnpm-lock.yaml` pnpm, `yarn.lock` yarn). Install only if `node_modules` is missing, from the lockfile (`npm ci`). A static site needs only a file server: `python3 -m http.server 8000 --bind 127.0.0.1 -d dist`.

2. **Start the server with the shell tool's `background` option, a log and a pid file, then wait until it answers.**
   - Start: [shell, background, no timeout: D=/tmp/opencode/$OPENCODE_SESSION_ID; mkdir -p $D; node_modules/.bin/vite --port 5173 --strictPort > $D/dev.log 2>&1 & echo $! > $D/dev.pid; wait]. Give a server no `timeout`: a background command is stopped when its timeout expires, which would take the server down mid-session. Run the server's own binary (the command inside the `dev` script) rather than `npm run dev`, so the recorded pid is the server itself; if you do use `npm run dev`, stop its process group as core 12.4 shows. Use a fixed port so later commands know the URL; `--strictPort` makes Vite fail instead of silently moving to another port.
   - Wait, in a separate call: [shell, timeout 90000: D=/tmp/opencode/$OPENCODE_SESSION_ID; for i in $(seq 120); do curl -fsS -o /dev/null http://127.0.0.1:5173/ && echo ready && break; sleep 0.5; done; tail -n 20 $D/dev.log]. If it never prints "ready", the log tail says why; read it rather than waiting longer.
   - Stop, when done: [shell: D=/tmp/opencode/$OPENCODE_SESSION_ID; kill $(cat $D/dev.pid); sleep 1; curl -fsS -o /dev/null http://127.0.0.1:5173/ && echo still-up || echo stopped]. If it is still up, a child process holds the port: find it with `ss -ltnp 'sport = :5173'` and kill that pid, which is yours because you started the server. Never `pkill node`.

3. **Look at the page with the installed browser; no download needed.** Begin each command with the `D=` line from the top. Find a browser with `command -v chromium google-chrome-stable google-chrome`.
   - Screenshot: `chromium --headless --screenshot=$D/shot.png --window-size=1280,800 --virtual-time-budget=3000 http://127.0.0.1:5173/` (use `--window-size=390,844` for a phone).
   - DOM after scripts ran: `chromium --headless --dump-dom http://127.0.0.1:5173/ > $D/dom.html`, then rg it for the text and elements you expect.
   - Console messages and errors: `chromium --headless --enable-logging=stderr --v=0 --dump-dom URL 2>&1 >/dev/null | rg CONSOLE`.
   Then look at the screenshot with [read /tmp/opencode/<session id>/shot.png]. If image input is refused for this model, rely on the text checks (DOM, accessibility snapshot, console, the layout probes below) and say in your report that no visual check was made.

4. **Script interactions with Playwright for Python, using the same browser.** Use it when clicks or typing matter. If `python3 -c "import playwright"` fails, a throwaway environment downloads only the Python package, not a browser: `uv run --no-project --with playwright python $D/check_ui.py http://127.0.0.1:5173/ $D`. Say in your report that you did. Never run `playwright install`, which downloads browsers, without asking.
   ```
   import shutil, sys
   from playwright.sync_api import sync_playwright
   url, out = sys.argv[1], sys.argv[2]
   with sync_playwright() as p:
       browser = p.chromium.launch(executable_path=shutil.which("chromium") or shutil.which("google-chrome-stable"))
       page = browser.new_page(viewport={"width": 1280, "height": 800})
       problems = []
       page.on("console", lambda m: m.type == "error" and problems.append(f"console: {m.text}"))
       page.on("pageerror", lambda e: problems.append(f"pageerror: {e}"))
       page.on("requestfailed", lambda r: problems.append(f"requestfailed: {r.url}"))
       page.goto(url, wait_until="networkidle")
       page.get_by_role("button", name="Add item").click()
       page.get_by_text("1 item").wait_for(timeout=5000)
       print(page.locator("body").aria_snapshot())
       print("overflow:", page.evaluate("document.documentElement.scrollWidth > window.innerWidth"))
       page.screenshot(path=f"{out}/after-click.png", full_page=True)
       print("\n".join(problems) or "no console errors or failed requests")
       browser.close()
   ```
   Wait for a condition (`wait_for`, a locator, a URL), never a fixed sleep. If the project already has `@playwright/test` configured, use its own `npx --no-install playwright test` instead.

5. **Verify these before calling the UI done:**
   - no console errors, page errors or failed requests (a missing asset shows up as `requestfailed`);
   - the required text and elements are present, checked by locator or by rg on the dumped DOM;
   - each interaction you changed produces the expected DOM change;
   - layout holds at desktop and phone widths, with no horizontal overflow (the `overflow` probe prints False);
   - the project's build, type check and lint pass (`npm run build` and whatever `jq .scripts package.json` lists).

6. **No accessibility regressions in what you change.** Report existing problems elsewhere on the page as follow-ups instead of fixing them unasked. The accessibility snapshot lists roles and names: an `img` with no name lacks alt text, and a `button` or `link` with no name has no accessible label. In the parts you changed, also check that every form field has a label, headings go in order without skipped levels, and the keyboard reaches each control: press Tab (`page.keyboard.press("Tab")`) and print `document.activeElement.outerHTML`. Normal-size text needs a contrast ratio of at least 4.5:1 against its background, large text 3:1 (WCAG 2 AA); compute it from the two colours rather than judging by eye.

7. **Debug UI bugs with the same red-first loop** as any other bug (the tellico-debugging skill): a Playwright script that fails while the bug is present is the repro, and it passes once the fix is in.

8. **Minified or bundled code.** Work from the source files and source maps when they exist. If you have to read a bundle, slice around a match in one call instead of dozens of `grep -o '.\{300\}name.\{300\}'` probes (a past session spent about thirty calls that way): `python3 -c "import sys; s=open(sys.argv[1], encoding='utf-8', errors='replace').read(); i=s.find(sys.argv[2]); print(i, s[max(0,i-400):i+400])" bundle.js PendingSave`. A formatter already in the project (`npx --no-install prettier --parser babel bundle.js`) makes it readable.

9. **Clean up and report.** Stop the servers you started and confirm they are gone (step 2); nothing you created should remain in the repository. Report the URL and widths you checked, the interactions exercised, the console and request errors found (or none), the build result, and whether a visual check was made or why not.
