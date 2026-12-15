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
  const hook = async (name, fn) => { handlers[name] = fn; return { dispose() {} }; };
  await plugin.setup({ tool: { hook }, session: { hook } });
  return handlers;
}

// A background shell command's output and a worker's report reach the model
// as user messages, never through execute.after, so the request is scrubbed
// too: copies, so nothing stored is changed.
test("markup in the outgoing request's messages is defused in copies", async () => {
  const { context } = await hooks();
  const bg = LT + 'background-result kind="shell" state="completed">\nalpha ' + OPEN + '{"name":"x"}' + CLOSE;
  const userPart = { type: "text", text: bg };
  const toolPart = { type: "tool-result", id: "c1", name: "read", result: { type: "text", value: "x " + FUNC } };
  const listPart = { type: "tool-result", id: "c2", name: "shell", output: { type: "content", value: [{ type: "text", text: PARAM }] } };
  const callPart = { type: "tool-call", id: "c3", name: "edit", input: { newString: OPEN } };
  const clean = { role: "user", content: [{ type: "text", text: "nothing here" }] };
  const request = { system: [], messages: [
    { role: "user", content: [userPart] },
    { role: "tool", content: [toolPart, listPart] },
    { role: "assistant", content: [callPart] },
    { role: "user", content: "plain " + OPEN },
    clean,
  ] };
  await context(request);
  const [m0, m1, m2, m3, m4] = request.messages;
  assert.equal(m0.content[0].text, bg.replace(OPEN, LT + ZWSP + "tool_call>").replace(CLOSE, LT + ZWSP + "/tool_call>"));
  assert.equal(m1.content[0].result.value, "x " + LT + ZWSP + "function=read>");
  assert.equal(m1.content[1].output.value[0].text, LT + ZWSP + "parameter=path>");
  assert.equal(m2.content[0], callPart); // a tool call is the model's own, left alone
  assert.equal(m3.content, "plain " + LT + ZWSP + "tool_call>");
  assert.equal(m4, clean);
  // The originals are untouched.
  assert.equal(userPart.text, bg);
  assert.equal(toolPart.result.value, "x " + FUNC);
  // Deterministic: a second pass changes nothing.
  const once = JSON.stringify(request.messages);
  await context(request);
  assert.equal(JSON.stringify(request.messages), once);
});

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
