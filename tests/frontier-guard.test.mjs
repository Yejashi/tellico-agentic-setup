import assert from "node:assert/strict";
import { test } from "node:test";

import guard, { check, isFrontierLead } from "../plugins/frontier-guard/index.js";

// Session rules beat agent rules in OpenCode 2.2.5, so t3code's full-access
// "*": "allow" would let the frontier lead edit despite its "edit": "deny".
// Measured on a real server; this plugin is what still stops it.
test("only the frontier lead is recognised, including t3code's build on the frontier instance", () => {
  assert.equal(isFrontierLead("frontier-tellico", {}), true);
  assert.equal(isFrontierLead("build", { TELLICO_T3CODE: "frontier" }), true);
  assert.equal(isFrontierLead("build", { TELLICO_T3CODE: "1" }), false);
  assert.equal(isFrontierLead("build", {}), false);
  for (const agent of ["orchestrate-tellico-0", "build-tellico-1", "tellico-worker-0", "plan", undefined]) {
    assert.equal(isFrontierLead(agent, { TELLICO_T3CODE: "frontier" }), false, String(agent));
  }
});

test("a write-type tool in a frontier session is blocked; everything else passes", async () => {
  const agents = { lead: "frontier-tellico", worker: "tellico-worker-1" };
  const agentOf = async id => agents[id];
  for (const tool of ["write", "edit", "multiedit", "patch", "apply_patch"]) {
    await assert.rejects(check(tool, "lead", agentOf), /frontier lead does not edit/);
  }
  await check("shell", "lead", agentOf);
  await check("read", "lead", agentOf);
  await check("subagent", "lead", agentOf);
  await check("write", "worker", agentOf);
});

test("an unknown session or a failed lookup lets the call through", async () => {
  await check("write", "lead", async () => { throw new Error("no such session"); });
  await check("write", "lead", async () => undefined);
  await check("write", "", async () => "frontier-tellico");
});

test("the plugin carries both OpenCode 1 and OpenCode 2 entry points", () => {
  assert.equal(guard.id, "tellico-frontier-guard");
  assert.equal(typeof guard.server, "function");
  assert.equal(typeof guard.setup, "function");
});
