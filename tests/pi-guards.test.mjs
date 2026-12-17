// The pi counterpart of the git guard and edit check: pi/extensions/tellico-guards,
// which imports its logic from the OpenCode plugins.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import extension from "../pi/extensions/tellico-guards/index.js";

function load() {
  const handlers = {};
  extension({ on: (name, fn) => { handlers[name] = fn; } });
  return handlers;
}

test("a destructive bash command is blocked with the reason, an ordinary one runs", async () => {
  const h = load();
  const blocked = await h.tool_call({ toolName: "bash", input: { command: "git reset --hard HEAD" } }, { cwd: process.cwd() });
  assert.equal(blocked.block, true);
  assert.match(blocked.reason, /^\[git-guard\] blocked: /);
  assert.equal(await h.tool_call({ toolName: "bash", input: { command: "git status --short" } }, { cwd: process.cwd() }), undefined);
  assert.equal(await h.tool_call({ toolName: "read", input: { path: "x" } }, { cwd: process.cwd() }), undefined);
  assert.equal(await h.tool_call(null, null), undefined, "never throws: pi would block the tool");
});

test("TELLICO_GIT_GUARD=0 turns the guard off", async (t) => {
  process.env.TELLICO_GIT_GUARD = "0";
  t.after(() => { delete process.env.TELLICO_GIT_GUARD; });
  assert.equal(await load().tool_call({ toolName: "bash", input: { command: "git clean -fdx" } }, { cwd: process.cwd() }), undefined);
});

test("an edit that leaves a Python file unparsable gets the problems appended, in one text part", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pi-guards-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, "bad.py"), "def f(:\n    return 1\n");
  writeFileSync(join(dir, "ok.py"), "x = 1\n");
  const h = load();
  const res = await h.tool_result({ toolName: "edit", isError: false, input: { path: "bad.py" }, content: [{ type: "text", text: "Edited bad.py" }] }, { cwd: dir });
  assert.equal(res.content.length, 1);
  assert.match(res.content[0].text, /^Edited bad\.py\n\nProblems in bad\.py after this edit:\n/);
  assert.equal(await h.tool_result({ toolName: "write", isError: false, input: { path: "ok.py" }, content: [] }, { cwd: dir }), undefined);
  assert.equal(await h.tool_result({ toolName: "edit", isError: true, input: { path: "bad.py" }, content: [] }, { cwd: dir }), undefined);
  assert.equal(await h.tool_result(null, null), undefined);
});
