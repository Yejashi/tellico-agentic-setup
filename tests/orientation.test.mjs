import assert from "node:assert/strict";
import { test } from "node:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import plugin from "../plugins/tellico-orientation/index.js";
import { describeGit, detect, detectCommands, progressFile, workflowRuns } from "../plugins/tellico-orientation/detect.js";

const hasGit = spawnSync("git", ["--version"]).status === 0;
let sessions = 0;

function workspace(t) {
  const dir = mkdtempSync(join(tmpdir(), "tellico-orientation-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function put(dir, path, text) {
  mkdirSync(join(dir, path, ".."), { recursive: true });
  writeFileSync(join(dir, path), text);
}

function git(dir, ...args) {
  const result = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "init.defaultBranch=main", ...args], { cwd: dir, encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
}

// The v2 plugin context as far as this plugin uses it.
async function fakeContext(directory, { existing = [], getFails = false } = {}) {
  const puts = [];
  let prompt;
  await plugin.setup({
    location: { directory: "/somewhere/else" },
    session: {
      hook: async (name, fn) => { assert.equal(name, "prompt"); prompt = fn; return { dispose() {} }; },
      get: async ({ sessionID }) => {
        if (getFails) throw new Error("no such session");
        return { id: sessionID, location: { directory } };
      },
      instructions: { entry: {
        put: async entry => { puts.push(entry); },
        list: async () => existing,
      } },
    },
  });
  const sessionID = "ses_test_" + ++sessions;
  return { puts, sessionID, prompt: (id = sessionID) => prompt({ sessionID: id, messageID: "msg_1", prompt: {} }) };
}

test("a session gets one entry: branch, uncommitted files, progress file, nested AGENTS.md and commands", { skip: !hasGit && "git not installed" }, async t => {
  const dir = workspace(t);
  git(dir, "init", "-q");
  put(dir, "package.json", JSON.stringify({ scripts: { test: "vitest run", lint: "eslint .", typecheck: "tsc --noEmit", build: "vite build" } }));
  put(dir, "pnpm-lock.yaml", "");
  put(dir, "AGENTS.md", "# Rules\nRecord progress in docs/STATUS.md as you go.\n");
  put(dir, "docs/STATUS.md", "# Status\n");
  put(dir, "packages/core/AGENTS.md", "core rules\n");
  put(dir, "node_modules/x/AGENTS.md", "ignored\n");
  put(dir, ".github/workflows/ci.yml", "jobs:\n  test:\n    steps:\n      - run: pnpm install\n      - run: pnpm test --reporter=dot\n      - name: lint\n        run: |\n          pnpm lint\n          pnpm typecheck\n");
  git(dir, "add", "-A");
  git(dir, "commit", "-qm", "init");
  put(dir, "src/new.ts", "export {};\n");
  put(dir, "package.json", JSON.stringify({ scripts: { test: "vitest run" } }));

  const { puts, prompt } = await fakeContext(dir);
  await prompt();
  await prompt();
  assert.equal(puts.length, 1, "put once per session");
  const { key, value } = puts[0];
  assert.equal(key, "tellico.project");
  assert.match(value, /verify before relying on it/);
  assert.match(value, /^- git: branch main, 2 uncommitted files \(run git status --short for which\)$/m);
  assert.match(value, /^- progress file: docs\/STATUS\.md \(named in AGENTS\.md\)$/m);
  assert.match(value, /^- nested AGENTS\.md: 1 \(packages\/core\/AGENTS\.md\); each arrives as a message when you first read a file under it$/m);
  assert.match(value, /^- test: \x60pnpm test\x60 \(package\.json, pnpm\)$/m);
  assert.match(value, /CI runs: \x60pnpm test --reporter=dot\x60; \x60pnpm lint\x60/);
  assert.ok(value.length <= 1100);
});

// The core prompt has the agent keep its plan in the progress file and
// replace stale content, so a spec must never be reported as one.
test("a progress file is reported only when AGENTS.md calls it one, or its name says so", t => {
  const dir = workspace(t);
  const run = agents => { put(dir, "AGENTS.md", agents); return progressFile(dir); };
  put(dir, "IMPLEMENTATION.md", "# Spec\n");
  put(dir, "docs/STATUS.md", "# Status\n");
  put(dir, "NOTES.md", "x\n");
  assert.equal(run("Build the application described in \x60IMPLEMENTATION.md\x60; do not stop after planning.\n"), "");
  assert.equal(run("See IMPLEMENTATION.md for the plan.\n"), "");
  assert.equal(run("Keep \x60docs/STATUS.md\x60 current.\n"), "docs/STATUS.md (named in AGENTS.md)");
  assert.equal(run("Update docs/STATUS.md with your status before you stop.\n"), "docs/STATUS.md (named in AGENTS.md)");
  assert.equal(run("The progress file is NOTES.md.\n"), "NOTES.md (named in AGENTS.md)");
  assert.equal(run("Write a handoff in NOTES.md at the end.\n"), "NOTES.md (named in AGENTS.md)");
  put(dir, ".agent/PLANS.md", "x\n");
  assert.equal(run("Build what IMPLEMENTATION.md describes; plan carefully.\n"), ".agent/PLANS.md");
});

test("package scripts are run with the package manager the lockfile implies", t => {
  const dir = workspace(t);
  put(dir, "package.json", JSON.stringify({ scripts: { test: "jest", lint: "eslint .", "type-check": "tsc", build: "tsc -b" } }));
  put(dir, "yarn.lock", "");
  const lines = detectCommands(dir);
  assert.deepEqual(lines, [
    "test: \x60yarn test\x60 (package.json, yarn)",
    "lint: \x60yarn lint\x60 (package.json, yarn)",
    "typecheck: \x60yarn type-check\x60 (package.json, yarn)",
    "build: \x60yarn build\x60 (package.json, yarn)",
  ]);
  put(dir, "package.json", JSON.stringify({ scripts: { test: "echo \"Error: no test specified\" && exit 1" } }));
  rmSync(join(dir, "yarn.lock"));
  assert.deepEqual(detectCommands(dir), []);
  put(dir, "package.json", JSON.stringify({ packageManager: "pnpm@9.0.0", scripts: { "test:unit": "vitest" } }));
  assert.deepEqual(detectCommands(dir), ["test: \x60pnpm test:unit\x60 (package.json, pnpm)"]);
  put(dir, "package.json", JSON.stringify({ scripts: { test: "node --test", build: "x" } }));
  assert.deepEqual(detectCommands(dir), ["test: \x60npm test\x60 (package.json, npm)", "build: \x60npm run build\x60 (package.json, npm)"]);
});

test("Python, Make, just, Cargo, Go and CMake projects", t => {
  const py = workspace(t);
  put(py, "pyproject.toml", "[project]\nname='x'\n[tool.pytest.ini_options]\n[tool.ruff]\n[tool.mypy]\n");
  put(py, "uv.lock", "");
  put(py, "tox.ini", "[tox]\n");
  rmSync(join(py, "uv.lock"));
  assert.deepEqual(detectCommands(py).slice(0, 1), [
    "test: \x60python3 -m pytest\x60 (pyproject.toml); \x60tox\x60 (tox.ini)",
  ]);
  put(py, "uv.lock", "");
  assert.deepEqual(detectCommands(py), [
    "test: \x60uv run python -m pytest\x60 (pyproject.toml); \x60tox\x60 (tox.ini)",
    "lint: \x60uv run ruff check .\x60 (pyproject.toml)",
    "typecheck: \x60uv run mypy .\x60 (pyproject.toml)",
  ]);
  const make = workspace(t);
  put(make, "Makefile", "CC := cc\nall: build\nbuild:\n\tcc x.c\ntest: build\n\t./t\nlint check:\n\tx\n");
  put(make, "justfile", "test *args:\n    cargo test {{args}}\nfmt:\n    x\n");
  assert.deepEqual(detectCommands(make), [
    "test: \x60make test\x60 (Makefile); \x60just test\x60 (justfile)",
    "build: \x60make build\x60 (Makefile)",
  ]);
  const native = workspace(t);
  put(native, "Cargo.toml", "[package]\n");
  put(native, "go.mod", "module x\n");
  put(native, "CMakeLists.txt", "project(x)\n");
  const lines = detectCommands(native);
  assert.match(lines[0], /^test: \x60cargo test\x60 \(Cargo\.toml\); \x60go test \.\/\.\.\.\x60 \(go\.mod\); \x60ctest --test-dir build\x60/);
  assert.match(lines.join("\n"), /lint: \x60cargo clippy\x60/);
  assert.match(lines.join("\n"), /build: .*cmake --build build/);
});

test("workflow run lines skip setup steps and keep the first few", t => {
  const dir = workspace(t);
  put(dir, ".github/workflows/a.yml", "steps:\n  - run: echo hi\n  - run: pip install -e .\n  - run: pytest -q\n  - run: >-\n      ruff check .\n  - run: |\n\n      make docs\n  - run: one more\n  - run: and another\n");
  assert.deepEqual(workflowRuns(dir), ["pytest -q", "ruff check .", "make docs", "one more"]);
  assert.deepEqual(workflowRuns(workspace(t)), []);
});

test("git status is summarised from the porcelain header", () => {
  assert.equal(describeGit("## main...origin/main [ahead 2]\n M a\n?? b\n"), "git: branch main (origin/main: ahead 2), 2 uncommitted files (run git status --short for which)");
  assert.equal(describeGit("## feature\n"), "git: branch feature, clean tree");
  assert.equal(describeGit("## No commits yet on main\n?? x\n"), "git: branch main (no commits yet), 1 uncommitted file (run git status --short for which)");
  assert.equal(describeGit("## HEAD (no branch)\n"), "git: branch detached HEAD, clean tree");
  assert.equal(describeGit(""), "");
});

test("outside a repository, with nothing to detect, nothing is put", async t => {
  const dir = workspace(t);
  assert.equal(await detect(dir), "");
  assert.equal(await detect(join(dir, "missing")), "");
  assert.equal(await detect(""), "");
  const { puts, prompt } = await fakeContext(dir);
  await prompt();
  assert.equal(puts.length, 0);
});

test("a session that already carries the same entry is not put again", async t => {
  const dir = workspace(t);
  put(dir, "go.mod", "module x\n");
  const value = await detect(dir);
  assert.ok(value);
  const same = await fakeContext(dir, { existing: [{ key: "tellico.project", value }] });
  await same.prompt();
  assert.equal(same.puts.length, 0);
  const changed = await fakeContext(dir, { existing: [{ key: "tellico.project", value: "old" }] });
  await changed.prompt();
  assert.equal(changed.puts.length, 1);
});

test("never throws: a failing session lookup falls back to the location, a failing put is swallowed", async t => {
  const dir = workspace(t);
  put(dir, "Cargo.toml", "[package]\n");
  let prompt;
  await plugin.setup({
    location: { directory: dir },
    session: {
      hook: async (name, fn) => { prompt = fn; return { dispose() {} }; },
      get: async () => { throw new Error("gone"); },
      instructions: { entry: { put: async () => { throw new Error("rejected"); } } },
    },
  });
  await prompt({ sessionID: "ses_throwing" });
  await prompt(null);
  await prompt({});
  // No session API at all.
  const dispose = await plugin.setup({});
  dispose();
});

test("TELLICO_ORIENTATION=0 turns it off", async t => {
  const dir = workspace(t);
  put(dir, "go.mod", "module x\n");
  process.env.TELLICO_ORIENTATION = "0";
  t.after(() => { delete process.env.TELLICO_ORIENTATION; });
  const { puts, prompt } = await fakeContext(dir);
  await prompt();
  assert.equal(puts.length, 0);
});

test("the default export is OpenCode 2's { id, setup }", () => {
  assert.deepEqual(Object.keys(plugin).sort(), ["id", "setup"]);
});
