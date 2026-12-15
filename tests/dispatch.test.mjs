import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import plugin from "../plugins/dispatch-balance/index.js";

// Drives the plugin through OpenCode 2's contract: hooks registered on the
// context, events shaped { sessionID, id, tool, input }, system parts
// { type: "text", text }.
async function load() {
  const handlers = {};
  let disposed = 0;
  const register = async (name, fn) => {
    handlers[name] = fn;
    return { dispose() { disposed++; } };
  };
  const dispose = await plugin.setup({ tool: { hook: register }, session: { hook: register } });
  return { handlers, dispose, disposed: () => disposed };
}

async function fixture(t, trace = true) {
  const dir = mkdtempSync(join(tmpdir(), "tellico-dispatch-"));
  const keys = ["TELLICO_AGENT_TRACE", "TELLICO_LEAD_NODE"];
  const previous = keys.map(key => process.env[key]);
  t.after(() => {
    keys.forEach((key, i) => {
      if (previous[i] === undefined) delete process.env[key];
      else process.env[key] = previous[i];
    });
    rmSync(dir, { recursive: true, force: true });
  });
  process.env.TELLICO_LEAD_NODE = "0";
  const path = join(dir, "trace.jsonl");
  if (trace) process.env.TELLICO_AGENT_TRACE = path;
  else delete process.env.TELLICO_AGENT_TRACE;
  return { dir, path, ...(await load()) };
}

async function before(handlers, id, input, tool = "subagent", sessionID = "lead") {
  await handlers["execute.before"]({ sessionID, id, tool, input });
}
async function after(handlers, id, tool = "subagent", sessionID = "lead") {
  await handlers["execute.after"]({ sessionID, id, tool });
}
async function system(handlers, sessionID = "lead") {
  const request = { sessionID, system: [] };
  await handlers.context(request);
  return request.system;
}
function records(path) {
  return readFileSync(path, "utf8").trim().split("\n").map(line => JSON.parse(line));
}

test("the system line describes background dispatch as one text part", async t => {
  const { handlers } = await fixture(t);
  const parts = await system(handlers);
  assert.equal(parts.length, 1);
  assert.equal(parts[0].type, "text");
  assert.match(parts[0].text, /Dispatch mode: background/);
  assert.match(parts[0].text, /acknowledgement, not worker completion/);
  assert.match(parts[0].text, /Idle workers are acceptable/);
  assert.doesNotMatch(parts[0].text, /foreground|background: true/);
});

test("the line is the same on every request, so the system text stays cacheable", async t => {
  const { handlers } = await fixture(t);
  const first = await system(handlers);
  await before(handlers, "a", { agent: "tellico-worker-0" });
  await before(handlers, "b", { agent: "tellico-worker-0" });
  assert.deepEqual(await system(handlers), first);
});

test("dispatch returns are recorded as acknowledgements, never completions", async t => {
  const { handlers, path } = await fixture(t);
  const input = { agent: "tellico-worker-1", sessionID: "ses_previous" };
  await before(handlers, "a", input);
  await before(handlers, "b", { agent: "tellico-worker-0" });
  await after(handlers, "a");
  await after(handlers, "b");
  const all = records(path);
  const returns = all.filter(r => r.event === "dispatch_return");
  assert.equal(returns.length, 2);
  assert.ok(returns.every(r => r.mode === "background" && r.completion_observable === false));
  const starts = all.filter(r => r.event === "dispatch_start");
  assert.deepEqual(starts.map(r => [r.worker, r.node, r.resumed]),
    [["tellico-worker-1", "1", true], ["tellico-worker-0", "0", false]]);
  assert.ok(starts.every(r => r.lead_node === "0"));
});

test("the older task spelling is still recognised as a dispatch", async t => {
  const { handlers, path } = await fixture(t);
  await before(handlers, "a", { subagent_type: "tellico-worker-0", task_id: "ses_x" }, "task");
  await after(handlers, "a", "task");
  const start = records(path).find(r => r.event === "dispatch_start");
  assert.equal(start.worker, "tellico-worker-0");
  assert.equal(start.resumed, true);
});

test("trace contains metadata only and isolates identical call IDs across sessions", async t => {
  const { handlers, path } = await fixture(t);
  const secret = "PRIVATE-COMMAND-AND-PROMPT";
  await before(handlers, "same", { command: secret, prompt: secret }, "shell", "one");
  await before(handlers, "same", { command: secret }, "shell", "two");
  await after(handlers, "same", "shell", "two");
  await after(handlers, "same", "shell", "one");
  assert.doesNotMatch(readFileSync(path, "utf8"), new RegExp(secret));
  const returns = records(path).filter(r => r.event === "tool_return");
  assert.deepEqual(returns.map(r => r.session), ["two", "one"]);
  assert.ok(returns.every(r => r.duration_ms >= 0));
  assert.equal(statSync(path).mode & 0o777, 0o600);
});

test("disabled trace writes nothing; malformed hook arguments are harmless", async t => {
  const { handlers, dir } = await fixture(t, false);
  await handlers["execute.before"]();
  await handlers["execute.after"]();
  await handlers.context();
  await handlers.context({ sessionID: "x" });
  await before(handlers, "a", {}, "read");
  await after(handlers, "a", "read");
  assert.throws(() => statSync(join(dir, "trace.jsonl")), { code: "ENOENT" });
});

test("trace failures and symlinks never fail tools or alter a symlink target", async t => {
  const { dir, path } = await fixture(t);
  const target = join(dir, "untouched");
  writeFileSync(target, "original");
  symlinkSync(target, path);
  const { handlers } = await load();
  await before(handlers, "a", {}, "read");
  await after(handlers, "a", "read");
  assert.equal(readFileSync(target, "utf8"), "original");
  process.env.TELLICO_AGENT_TRACE = join(dir, "missing-parent", "trace");
  const failed = await load();
  await before(failed.handlers, "b", {}, "read");
  await after(failed.handlers, "b", "read");
});

test("the default export is OpenCode 2's { id, setup } and disposal releases every hook", async t => {
  assert.deepEqual(Object.keys(plugin).sort(), ["id", "setup"]);
  const { dispose, disposed } = await fixture(t);
  await dispose();
  assert.equal(disposed(), 3);
});
