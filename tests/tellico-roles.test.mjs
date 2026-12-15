import assert from "node:assert/strict";
import { test } from "node:test";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const SIX = ["build-tellico-0", "build-tellico-1", "orchestrate-tellico-0", "orchestrate-tellico-1",
  "tellico-worker-0", "tellico-worker-1"];
const BUILTIN = new Set(["build", "general", "explore", "compaction", "title", "summary", "plan"]);

// The installed layout: <config_dir>/plugins/tellico-roles/ beside
// <config_dir>/prompts/roles/ and <config_dir>/opencode.json. The plugin finds
// both relative to its own file, so it is loaded from a copy laid out that way.
async function installed(t, { agents = SIX, roles = ["build", "orchestrate", "worker"], config } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "tellico-roles-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, "plugins/tellico-roles"), { recursive: true });
  mkdirSync(join(dir, "prompts/roles"), { recursive: true });
  for (const file of ["index.js", "package.json"]) {
    copyFileSync(join(root, "plugins/tellico-roles", file), join(dir, "plugins/tellico-roles", file));
  }
  for (const role of roles) writeFileSync(join(dir, "prompts/roles", role + ".md"), `ROLE ${role}\n`);
  writeFileSync(join(dir, "opencode.json"), config ?? JSON.stringify({
    agent: Object.fromEntries(agents.map(id => [id, { prompt: "{file:./prompts/core.md}" }])),
  }));
  const plugin = (await import(pathToFileURL(join(dir, "plugins/tellico-roles/index.js")).href)).default;
  return { dir, plugin };
}

function env(t, vars) {
  const saved = {};
  for (const [name, value] of Object.entries(vars)) {
    saved[name] = process.env[name];
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  t.after(() => {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });
}

// A stand-in for OpenCode 2.5.0's agent editor at the point a plugin's
// transform runs: only the built-in agents exist yet, and update() creates
// whatever it is given.
async function transform(plugin, { withGet = true } = {}) {
  const updated = {};
  let disposed = 0;
  let callback;
  const dispose = await plugin.setup({
    agent: { transform: async fn => { callback = fn; return () => { disposed++; }; } },
  });
  const editor = {
    update(id, fn) { const agent = updated[id] ?? {}; fn(agent); updated[id] = agent; },
  };
  if (withGet) editor.get = id => (BUILTIN.has(id) ? { id } : undefined);
  callback(editor);
  return { updated, dispose, disposed: () => disposed };
}

test("each Tellico agent gets its role tail as selected-only instructions", async t => {
  env(t, { TELLICO_T3CODE: undefined, OPENCODE_CONFIG: undefined });
  const { plugin } = await installed(t);
  const { updated } = await transform(plugin);
  assert.deepEqual(Object.keys(updated).sort(), [...SIX].sort());
  for (const id of ["build-tellico-0", "build-tellico-1"]) {
    assert.deepEqual(updated[id].instructions, { selected: "ROLE build", unselected: "" });
  }
  for (const id of ["orchestrate-tellico-0", "orchestrate-tellico-1"]) {
    assert.equal(updated[id].instructions.selected, "ROLE orchestrate");
  }
  for (const id of ["tellico-worker-0", "tellico-worker-1"]) {
    assert.equal(updated[id].instructions.selected, "ROLE worker");
  }
});

test("OpenCode's build agent gets the build role only for t3code's server", async t => {
  env(t, { TELLICO_T3CODE: undefined, OPENCODE_CONFIG: undefined });
  const { plugin } = await installed(t);
  assert.equal((await transform(plugin)).updated.build, undefined);
  process.env.TELLICO_T3CODE = "1";
  assert.equal((await transform(plugin)).updated.build.instructions.selected, "ROLE build");
  process.env.TELLICO_T3CODE = "0";
  assert.equal((await transform(plugin)).updated.build, undefined);
});

test("an id the config does not define is never created", async t => {
  env(t, { TELLICO_T3CODE: undefined, OPENCODE_CONFIG: undefined });
  const { plugin } = await installed(t, { agents: ["build-tellico-0", "tellico-worker-1"] });
  const { updated } = await transform(plugin);
  assert.deepEqual(Object.keys(updated).sort(), ["build-tellico-0", "tellico-worker-1"]);
});

test("the config OPENCODE_CONFIG names counts too", async t => {
  env(t, { TELLICO_T3CODE: undefined });
  const { dir, plugin } = await installed(t, { agents: [] });
  const other = join(dir, "elsewhere.json");
  writeFileSync(other, JSON.stringify({ agent: { "orchestrate-tellico-1": {} } }));
  env(t, { OPENCODE_CONFIG: other });
  assert.deepEqual(Object.keys((await transform(plugin)).updated), ["orchestrate-tellico-1"]);
});

test("a missing role file skips that role, and nothing throws", async t => {
  env(t, { TELLICO_T3CODE: "1", OPENCODE_CONFIG: undefined });
  const { plugin } = await installed(t, { roles: ["worker"] });
  const { updated } = await transform(plugin);
  assert.deepEqual(Object.keys(updated).sort(), ["tellico-worker-0", "tellico-worker-1"]);
});

test("an unreadable config and an editor without get() update nothing, and nothing throws", async t => {
  env(t, { TELLICO_T3CODE: "1", OPENCODE_CONFIG: undefined });
  const { plugin } = await installed(t, { config: "{ not json" });
  assert.deepEqual((await transform(plugin, { withGet: false })).updated, {});
  // With get(), the built-in build agent still qualifies for t3code.
  assert.deepEqual(Object.keys((await transform(plugin)).updated), ["build"]);
});

// A lead and a worker are served by different providers, so OpenCode's
// identity block differs between them; the rewrite makes it the same.
test("the identity block becomes the model id alone, for Tellico agents only", async t => {
  env(t, { TELLICO_T3CODE: undefined, OPENCODE_CONFIG: undefined });
  const { plugin } = await installed(t);
  let context;
  await plugin.setup({ agent: { transform: async () => () => {} }, session: { hook: async (name, fn) => { assert.equal(name, "context"); context = fn; return { dispose() {} }; } } });
  const request = (agent, name, provider) => ({
    agent, model: { id: "qwen3.8-27b-gsq-iq3s", providerID: provider },
    system: [{ type: "text", text: "CORE" }, { type: "text", text: "# Your Model\n- Name: " + name + "\n- Provider ID: " + provider + "\n- Model ID: qwen3.8-27b-gsq-iq3s" }, { type: "text", text: "REST" }],
  });
  const lead = request("orchestrate-tellico-0", "Tellico 0", "tellico-0");
  const worker = request("tellico-worker-0", "Tellico 0 worker", "tellico-0-worker");
  context(lead);
  context(worker);
  assert.deepEqual(lead.system, worker.system);
  assert.equal(lead.system[1].text, "# Your Model\n- Model ID: qwen3.8-27b-gsq-iq3s");
  assert.equal(lead.system[2].text, "REST");
  const other = request("general", "Other", "elsewhere");
  const before = JSON.stringify(other);
  context(other);
  assert.equal(JSON.stringify(other), before);
  const t3 = request("build", "Tellico 1", "tellico-1");
  context(t3);
  assert.match(t3.system[1].text, /Provider ID/);
  process.env.TELLICO_T3CODE = "1";
  context(t3);
  assert.equal(t3.system[1].text, "# Your Model\n- Model ID: qwen3.8-27b-gsq-iq3s");
  context({ agent: "tellico-worker-1" });
  context(null);
});

test("a failing transform registration does not throw, and dispose undoes the registration", async t => {
  env(t, { TELLICO_T3CODE: undefined, OPENCODE_CONFIG: undefined });
  const { plugin } = await installed(t);
  const broken = await plugin.setup({ agent: { transform: async () => { throw new Error("no"); } } });
  broken();
  const missing = await plugin.setup({});
  missing();
  const run = await transform(plugin);
  await run.dispose();
  assert.equal(run.disposed(), 1);
});

test("the default export is OpenCode 2's { id, setup }", async t => {
  const { plugin } = await installed(t);
  assert.deepEqual(Object.keys(plugin).sort(), ["id", "setup"]);
  assert.equal(plugin.id, "tellico-roles");
});
