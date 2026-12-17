import assert from "node:assert/strict";
import { test } from "node:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const config = JSON.parse(readFileSync(join(root, "config/opencode.json"), "utf8"));
const SIX = ["build-tellico-0", "build-tellico-1", "orchestrate-tellico-0", "orchestrate-tellico-1",
  "tellico-worker-0", "tellico-worker-1"];

function files(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const path = join(dir, entry.name);
    return entry.isDirectory() ? files(path) : [path];
  });
}
const content = [...files(join(root, "prompts")), ...files(join(root, "skills")), join(root, "pi/APPEND_SYSTEM.md")];

// Each of these has a reason to stay out of an always-on prompt or a skill:
// literal tool-call markup can trip llama.cpp's tool-call grammar (#32853);
// a placeholder is rendered by sed only in the config files, never here;
// node numbers, host names and thinking levels are per launch, and anything
// launch-specific breaks the byte-identical prefix leads and workers share.
const FORBIDDEN = [
  ["<tool_call", /<tool_call/],
  ["<function=", /<function=/],
  ["<parameter", /<parameter/],
  ["__TELLICO_", /__TELLICO_/],
  ["tellico-compute", /tellico-compute/i],
  ["node 0 / node 1", /\bnode [01]\b/i],
  ["a thinking level", /\bxhigh\b|reasoning_effort|enable_thinking|\/think-(off|low|medium)/i],
];

// AGENTS.md is read into every session working on this repository, and the
// docs get read and quoted by agents, so the markup rule holds there too.
test("AGENTS.md, README.md and docs carry no tool-call markup", () => {
  const docs = [join(root, "AGENTS.md"), join(root, "README.md"),
    ...files(join(root, "docs")).filter(path => path.endsWith(".md"))];
  for (const path of docs) {
    const text = readFileSync(path, "utf8");
    for (const [name, pattern] of FORBIDDEN.slice(0, 3)) {
      assert.doesNotMatch(text, pattern, `${relative(root, path)} contains ${name}`);
    }
  }
});

test("prompts and skills carry no tool-call markup, placeholders or launch-specific facts", () => {
  assert.ok(content.length >= 5);
  for (const path of content) {
    const text = readFileSync(path, "utf8");
    for (const [name, pattern] of FORBIDDEN) {
      assert.doesNotMatch(text, pattern, `${relative(root, path)} contains ${name}`);
    }
  }
});

test("all six Tellico agents name the same core prompt, byte for byte", () => {
  for (const id of SIX) assert.equal(config.agent[id].prompt, "{file:./prompts/core.md}", id);
});

// Ceilings, so a later edit cannot quietly grow what every request carries.
// Raise one deliberately, with the measurement that justifies it.
const CEILINGS = [
  ["prompts/core.md", 42 * 1024],
  ["prompts/core-extended.md", 60 * 1024],
  ["pi/APPEND_SYSTEM.md", 40 * 1024],
  ...readdirSync(join(root, "prompts/roles")).map(name => ["prompts/roles/" + name, 10 * 1024]),
  ...readdirSync(join(root, "skills")).map(name => [`skills/${name}/SKILL.md`, 12 * 1024]),
];

test("prompt, role and skill files stay under their size ceilings", () => {
  assert.deepEqual(readdirSync(join(root, "prompts/roles")).sort(), ["build.md", "orchestrate.md", "worker.md"]);
  for (const [path, limit] of CEILINGS) {
    const size = statSync(join(root, path)).size;
    assert.ok(size <= limit, `${path} is ${size} bytes, over its ceiling of ${limit}`);
  }
});

test("every skill is a tellico-* directory whose SKILL.md names it and says when to load it", () => {
  const names = readdirSync(join(root, "skills"));
  assert.ok(names.length > 0);
  for (const name of names) {
    assert.match(name, /^tellico-[a-z0-9-]+$/);
    const text = readFileSync(join(root, "skills", name, "SKILL.md"), "utf8");
    const front = /^---\n([\s\S]*?)\n---\n/.exec(text);
    assert.ok(front, `${name}: no frontmatter`);
    assert.match(front[1], new RegExp(`^name: ${name}$`, "m"), name);
    assert.match(front[1], /^description: .{20,}$/m, name);
  }
});
