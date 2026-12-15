import assert from "node:assert/strict";
import { test } from "node:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import plugin from "../plugins/tellico-edit-check/index.js";
import { format, kindOf, onPath } from "../plugins/tellico-edit-check/check.js";

function workspace(t) {
  const dir = mkdtempSync(join(tmpdir(), "tellico-edit-check-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function hook(directory) {
  let handler;
  await plugin.setup({
    location: { directory },
    tool: { hook: async (name, fn) => { assert.equal(name, "execute.after"); handler = fn; return { dispose() {} }; } },
  });
  // What OpenCode 2.5.0 hands the hook for a completed edit: the result's
  // content is what the model reads.
  return async (tool, input, status = "completed") => {
    const event = { tool, input, status, result: { output: "Edited " + input.path, content: [{ type: "text", text: "Edited " + input.path }] } };
    await handler(event);
    return event.result.content.map(part => part.text).join("\n");
  };
}

const appended = text => text.split("\n\n").slice(1).join("\n\n");
const hasYaml = spawnSync("python3", ["-c", "import yaml"]).status === 0;

test("a Python file left unparsable gets the error, by the path the agent gave", async t => {
  const dir = workspace(t);
  const run = await hook(dir);
  writeFileSync(join(dir, "bad.py"), "def f(:\n    return 1\n");
  const seen = await run("edit", { path: "bad.py", oldString: "a", newString: "b" });
  assert.match(seen, /^Edited bad\.py\n\nProblems in bad\.py after this edit:\nbad\.py:1:\d+: SyntaxError/);
  assert.ok(!seen.includes(dir), "absolute paths are shown as the agent's own");
  writeFileSync(join(dir, "ok.py"), "x = 1\n");
  assert.equal(appended(await run("write", { path: join(dir, "ok.py"), content: "x = 1\n" })), "");
});

test("ruff's undefined-name rule runs when ruff is installed", { skip: !onPath("ruff") && "ruff not on PATH" }, async t => {
  const dir = workspace(t);
  const run = await hook(dir);
  writeFileSync(join(dir, "undef.py"), "def f():\n    return missing_name\n");
  assert.match(await run("edit", { path: "undef.py" }), /F821/);
});

test("JavaScript, JSON and shell are checked; JSONC and JSX are not reported", async t => {
  const dir = workspace(t);
  const run = await hook(dir);
  writeFileSync(join(dir, "bad.mjs"), "export function (\n");
  assert.match(await run("write", { path: "bad.mjs" }), /Problems in bad\.mjs after this edit:\n[\s\S]*SyntaxError/);
  writeFileSync(join(dir, "bad.json"), '{\n  "a": 1,\n  "b": }\n');
  assert.match(await run("edit", { path: "bad.json" }), /Problems in bad\.json after this edit:\n.*JSON/);
  writeFileSync(join(dir, "tsconfig.json"), '{\n  // comment\n  "compilerOptions": {},\n}\n');
  assert.equal(appended(await run("edit", { path: "tsconfig.json" })), "");
  writeFileSync(join(dir, "app.js"), "const view = <div />;\n");
  assert.equal(appended(await run("edit", { path: "app.js" })), "");
  writeFileSync(join(dir, "bad.sh"), "#!/bin/sh\nif then\n");
  assert.match(await run("edit", { path: "bad.sh" }), /Problems in bad\.sh after this edit:\nbad\.sh: .*line 2/);
  writeFileSync(join(dir, "tool"), "#!/usr/bin/env bash\nset -eu\nlist=(a b)\n[[ -n x ]] && echo ok\n");
  assert.equal(kindOf(join(dir, "tool")), "bash");
  assert.equal(appended(await run("write", { path: "tool" })), "");
});

test("YAML is parsed when PyYAML is importable, custom tags included", { skip: !hasYaml && "PyYAML not importable" }, async t => {
  const dir = workspace(t);
  const run = await hook(dir);
  writeFileSync(join(dir, "ci.yml"), "jobs: [a, b\nsteps: c\n");
  assert.match(await run("edit", { path: "ci.yml" }), /Problems in ci\.yml after this edit:/);
  writeFileSync(join(dir, "stack.yaml"), "Value: !Ref Bucket\n---\nsecond: doc\n");
  assert.equal(appended(await run("edit", { path: "stack.yaml" })), "");
});

// With -c, Python puts the working directory first on sys.path, so without
// -I an "import yaml" in the checker would run the repository's own yaml.py.
test("the Python checkers never import modules from the project under edit", async t => {
  const dir = workspace(t);
  const run = await hook(dir);
  const marker = join(dir, "PWNED");
  const plant = "open(" + JSON.stringify(marker) + ", 'w').write('ran')\n";
  writeFileSync(join(dir, "yaml.py"), plant);
  writeFileSync(join(dir, "site.py"), plant);
  writeFileSync(join(dir, "c.yaml"), "a: 1\n");
  writeFileSync(join(dir, "ok.py"), "x = 1\n");
  await run("edit", { path: "c.yaml" });
  await run("write", { path: "ok.py" });
  assert.equal(existsSync(marker), false);
});

test("long reports are cut to twenty lines, each line to 300 characters", () => {
  const report = Array.from({ length: 50 }, (_, i) => "/abs/x.py:" + (i + 1) + ": F821 " + "y".repeat(i === 0 ? 500 : 3)).join("\n");
  const lines = format("x.py", "/abs/x.py", report).split("\n");
  assert.equal(lines[0], "Problems in x.py after this edit:");
  assert.equal(lines.length, 21);
  assert.ok(lines[1].startsWith("x.py:1: F821 ") && lines[1].length === 300);
  assert.equal(lines[20], "... (31 more lines)");
  assert.equal(format("x.py", "/abs/x.py", "\n\n"), "");
});

test("silent for other tools, failed edits, TypeScript, unknown files and missing files", async t => {
  const dir = workspace(t);
  const run = await hook(dir);
  writeFileSync(join(dir, "bad.ts"), "let x: = ;\n");
  writeFileSync(join(dir, "notes.txt"), "{{{\n");
  writeFileSync(join(dir, "bad.py"), "def f(:\n");
  assert.equal(appended(await run("edit", { path: "bad.ts" })), "");
  assert.equal(appended(await run("edit", { path: "notes.txt" })), "");
  assert.equal(appended(await run("edit", { path: "gone.py" })), "");
  assert.equal(appended(await run("read", { path: "bad.py" })), "");
  assert.equal(appended(await run("edit", { path: "bad.py" }, "error")), "");
});

test("the older filePath spelling and an empty content list are handled", async t => {
  const dir = workspace(t);
  let handler;
  await plugin.setup({ location: { directory: dir }, tool: { hook: async (name, fn) => { handler = fn; return { dispose() {} }; } } });
  writeFileSync(join(dir, "bad.py"), "def f(:\n");
  const event = { tool: "write", status: "completed", input: { filePath: join(dir, "bad.py") }, result: { output: "Wrote file", content: [] } };
  await handler(event);
  // One text part, never two: Magic Context turns a multi-part result into a JSON array literal.
  assert.equal(event.result.content.length, 1);
  assert.match(event.result.content[0].text, /^Wrote file\n\nProblems in .*bad\.py after this edit:/);
  await handler(null);
  await handler({ tool: "edit", status: "completed", input: null, result: {} });
  await handler({ tool: "edit", status: "completed", input: { path: "bad.py" }, result: null });
});

test("TELLICO_EDIT_CHECK=0 turns it off", async t => {
  const dir = workspace(t);
  const run = await hook(dir);
  writeFileSync(join(dir, "bad.py"), "def f(:\n");
  process.env.TELLICO_EDIT_CHECK = "0";
  t.after(() => { delete process.env.TELLICO_EDIT_CHECK; });
  assert.equal(appended(await run("edit", { path: "bad.py" })), "");
});

test("the default export is OpenCode 2's { id, setup }", () => {
  assert.deepEqual(Object.keys(plugin).sort(), ["id", "setup"]);
});
