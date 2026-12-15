import assert from "node:assert/strict";
import { test } from "node:test";

import plugin from "../plugins/tellico-markup-scrub/index.js";

// Spelled in pieces, like the plugin, so this file carries no live markup.
const LT = "<";
const OPEN = LT + "tool_call>";
const CLOSE = LT + "/tool_call>";
const FUNC = LT + "function=read>";
const PARAM = LT + "parameter=path>";
const ZWSP = "​";

async function hooks() {
  const handlers = {};
  await plugin.setup({ tool: { hook: async (name, fn) => { handlers[name] = fn; return { dispose() {} }; } } });
  return handlers;
}

test("tool-call markup in a tool result gets a zero-width space after its <", async () => {
  const { "execute.after": after } = await hooks();
  const text = "line 1\n" + OPEN + '{"name": "x"}' + CLOSE + "\n" + FUNC + PARAM + "a" + LT + "/parameter>";
  for (const tool of ["read", "grep", "shell", "webfetch", "websearch"]) {
    const event = { tool, status: "completed", result: { output: text, content: [{ type: "text", text }] } };
    await after(event);
    const seen = event.result.content[0].text;
    for (const marker of [OPEN, CLOSE, LT + "function=", LT + "parameter="]) assert.ok(!seen.includes(marker), tool + " " + marker);
    assert.equal(seen.replaceAll(ZWSP, ""), text);
    assert.ok(seen.includes(LT + ZWSP + "tool_call>"));
    // A closing parameter tag is not a trigger and is left alone.
    assert.ok(seen.includes(LT + "/parameter>"));
  }
});

test("output is covered when content is empty, including the read tool's object form", async () => {
  const { "execute.after": after } = await hooks();
  const plain = { tool: "shell", status: "completed", result: { output: "x " + OPEN, content: [] } };
  await after(plain);
  assert.equal(plain.result.output, "x " + LT + ZWSP + "tool_call>");
  const read = { tool: "read", status: "completed", result: { output: { type: "text", offset: 1, content: OPEN }, content: [] } };
  await after(read);
  assert.equal(read.result.output.content, LT + ZWSP + "tool_call>");
});

test("other tools, failed calls and clean text pass through untouched", async () => {
  const { "execute.after": after } = await hooks();
  const edit = { tool: "edit", status: "completed", result: { content: [{ type: "text", text: OPEN }] } };
  await after(edit);
  assert.equal(edit.result.content[0].text, OPEN);
  const failed = { tool: "read", status: "error", error: new Error(OPEN) };
  await after(failed);
  const clean = { tool: "read", status: "completed", result: { content: [{ type: "text", text: "a < b && c > d, x<tool>" }] } };
  await after(clean);
  assert.equal(clean.result.content[0].text, "a < b && c > d, x<tool>");
  await after(null);
  await after({ tool: "read", status: "completed", result: null });
  await after({ tool: "read", status: "completed", result: { content: [null, { type: "image" }] } });
});

test("a defused string copied back into an edit or a command is restored to the file's bytes", async () => {
  const { "execute.before": before } = await hooks();
  const defused = LT + ZWSP + "tool_call>";
  const edit = { tool: "edit", input: { path: "a.py", oldString: "x = '" + defused + "'", newString: "y = '" + defused + "'" } };
  await before(edit);
  assert.equal(edit.input.oldString, "x = '" + OPEN + "'");
  assert.equal(edit.input.newString, "y = '" + OPEN + "'");
  const shell = { tool: "shell", input: { command: "grep -rn '" + LT + ZWSP + "function=' src" } };
  await before(shell);
  assert.equal(shell.input.command, "grep -rn '" + LT + "function=' src");
  // A zero-width space anywhere else is the file's own.
  const other = { tool: "edit", input: { oldString: "a" + ZWSP + "b", newString: LT + ZWSP + "div>" } };
  await before(other);
  assert.equal(other.input.oldString, "a" + ZWSP + "b");
  assert.equal(other.input.newString, LT + ZWSP + "div>");
  await before({ tool: "edit", input: null });
  await before(null);
});

test("the default export is OpenCode 2's { id, setup }", () => {
  assert.deepEqual(Object.keys(plugin).sort(), ["id", "setup"]);
});
