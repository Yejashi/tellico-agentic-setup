import assert from "node:assert/strict";
import { test } from "node:test";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";

const root = fileURLToPath(new URL("../", import.meta.url));
const config = JSON.parse(readFileSync(join(root, "config/opencode.json"), "utf8"));

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "tellico-launcher-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const bin = join(dir, "bin");
  const configHome = join(dir, "config");
  const installed = join(configHome, "tellico-qwen");
  mkdirSync(bin);
  mkdirSync(join(installed, "lib"), { recursive: true });
  copyFileSync(join(root, "bin/opencode-tellico"), join(bin, "opencode-tellico"));
  writeFileSync(join(bin, "tellico-qwen-tunnel"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  writeFileSync(join(installed, "opencode.json"), JSON.stringify(config));
  mkdirSync(join(configHome, "cortexkit"));
  writeFileSync(join(configHome, "cortexkit/magic-context.jsonc"), "{}\n");
  // The real library, so helpers such as tellico_key_file are the shipped
  // ones; the stubs below then replace what would touch the system.
  writeFileSync(join(installed, "lib/checks.sh"), readFileSync(join(root, "lib/checks.sh"), "utf8") + `
tellico_default_lead_node() { printf '1\\n'; }
tellico_opencode_standalone_flag() { printf '%s\\n' --standalone; }
tellico_opencode_major() { printf '%s\\n' "$TELLICO_TEST_MAJOR"; }
tellico_cli_plugin_overlay() { printf '%s\\n' '{"plugins":["kept-user-plugin"]}'; }
`);
  const capture = join(dir, "capture.mjs");
  writeFileSync(capture, `process.stdout.write(JSON.stringify({
args: process.argv.slice(2),
config: process.env.OPENCODE_CONFIG_CONTENT ? JSON.parse(process.env.OPENCODE_CONFIG_CONTENT) : null,
background: process.env.OPENCODE_EXPERIMENTAL_BACKGROUND_SUBAGENTS,
lead: process.env.TELLICO_LEAD_NODE,
connection: process.env.TELLICO_CONNECTION,
gatewayUrl: process.env.TELLICO_CONNECTION_GATEWAY_URL,
remoteControl: process.env.TELLICO_REMOTE_CONTROL,
relayUrl: process.env.TELLICO_RELAY_URL,
relayKeyFile: process.env.TELLICO_RELAY_KEY_FILE,
exa: process.env.OPENCODE_ENABLE_EXA,
cli: process.env.OPENCODE_CLI_CONFIG_CONTENT
}));`);
  writeFileSync(join(bin, "opencode"), '#!/bin/sh\nexec "$TELLICO_TEST_NODE" "$TELLICO_TEST_CAPTURE" "$@"\n', { mode: 0o755 });
  const env = { PATH: bin + ":" + process.env.PATH, XDG_CONFIG_HOME: configHome,
    TELLICO_TEST_MAJOR: "2", TELLICO_TEST_NODE: process.execPath,
    TELLICO_TEST_CAPTURE: capture };
  return {
    dir,
    installed,
    run(args = [], extraEnv = {}) {
      const result = spawnSync("sh", [join(bin, "opencode-tellico"), ...args], {
        env: { ...env, ...extraEnv }, encoding: "utf8", timeout: 5000,
      });
      assert.ifError(result.error);
      return { ...result, captured: result.status === 0 ? JSON.parse(result.stdout) : null };
    },
  };
}

test("default launch opens on build-tellico, keeps medium and dispatches in the foreground", t => {
  const { captured, status } = fixture(t).run();
  assert.equal(status, 0);
  assert.equal(captured.background, "false");
  assert.equal(captured.config.default_agent, "build-tellico-1");
  assert.equal(config.agent[captured.config.default_agent].variant, "medium");
  assert.equal(captured.config.websearch.provider, "tavily");
});

test("orchestrate opens on the delegating lead", t => {
  const f = fixture(t);
  for (const launch of [f.run(["0", "--orchestrate"]), f.run(["0"], { TELLICO_SOLO: "0" })]) {
    assert.equal(launch.status, 0);
    assert.equal(launch.captured.config.default_agent, "orchestrate-tellico-0");
  }
  assert.equal(f.run(["0", "--solo"]).captured.config.default_agent, "build-tellico-0");
});

test("background dispatch is opt-in for an interactive session", t => {
  const f = fixture(t);
  for (const value of ["1", "true", "on"]) {
    assert.equal(f.run(["0", "--orchestrate"], { TELLICO_BACKGROUND_SUBAGENTS: value }).captured.background, "true");
  }
  assert.equal(f.run(["serve"], { TELLICO_BACKGROUND_SUBAGENTS: "1" }).captured.background, "true");
});

test("disabled mode overrides an inherited upstream enable flag", t => {
  const { captured } = fixture(t).run(["0"], {
    TELLICO_BACKGROUND_SUBAGENTS: "0", OPENCODE_EXPERIMENTAL_BACKGROUND_SUBAGENTS: "true",
  });
  assert.equal(captured.background, "false");
});

test("one-shot run is foreground despite both inherited background flags", t => {
  const { captured } = fixture(t).run(["0", "run", "Review this repository"], {
    TELLICO_BACKGROUND_SUBAGENTS: "1", OPENCODE_EXPERIMENTAL_BACKGROUND_SUBAGENTS: "true",
  });
  assert.equal(captured.background, "false");
  assert.deepEqual(captured.args, ["run", "--standalone", "--model",
    "tellico-0/qwen3.8-27b-gsq-iq3s", "Review this repository"]);
});

test("serve starts a private API server with the session config and the TUI's foreground dispatch", t => {
  const { captured, status } = fixture(t).run(["0", "--orchestrate", "--think", "low", "serve",
    "--hostname", "127.0.0.1", "--port", "4123"], { OPENCODE_EXPERIMENTAL_BACKGROUND_SUBAGENTS: "true" });
  assert.equal(status, 0);
  // No --standalone: plain serve is already private, only --service is shared.
  assert.deepEqual(captured.args, ["serve", "--hostname", "127.0.0.1", "--port", "4123"]);
  assert.equal(captured.background, "false");
  assert.equal(captured.config.default_agent, "orchestrate-tellico-0");
  assert.equal(captured.config.agent["tellico-worker-1"].variant, "low");
  assert.equal(captured.config.websearch.provider, "tavily");
});

test("serve still honours a disabled background mode", t => {
  const { captured } = fixture(t).run(["serve"], { TELLICO_BACKGROUND_SUBAGENTS: "0" });
  assert.equal(captured.background, "false");
  assert.deepEqual(captured.args, ["serve"]);
});

test("no --connection leaves the installed providers alone", t => {
  const { captured } = fixture(t).run(["serve"]);
  // Only the workers' thinking level; no endpoint or key is repointed.
  assert.deepEqual(Object.keys(captured.config.provider), ["tellico-0-worker", "tellico-1-worker"]);
  for (const entry of Object.values(captured.config.provider)) assert.equal(entry.options, undefined);
  assert.equal(captured.connection, undefined);
});

test("--connection gateway repoints all four providers at the gateway with its own key file", t => {
  const f = fixture(t);
  writeFileSync(join(f.installed, "client.env"),
    "TELLICO_MODE='tunnel'\nTELLICO_GATEWAY_URL='https://gw.example/v1'\nTELLICO_QWEN_PORT0='18080'\nTELLICO_QWEN_PORT1='18081'\n");
  writeFileSync(join(f.installed, "api-key.gateway"), "k", { mode: 0o600 });
  const { captured, status } = f.run(["--connection", "gateway", "serve"]);
  assert.equal(status, 0);
  const key = `{file:${join(f.installed, "api-key.gateway")}}`;
  for (const name of ["tellico-0-worker", "tellico-1-worker"]) delete captured.config.provider[name].models;
  assert.deepEqual(captured.config.provider, {
    "tellico-0": { options: { baseURL: "https://gw.example/v1/node0", apiKey: key } },
    "tellico-0-worker": { options: { baseURL: "https://gw.example/v1/node0", apiKey: key } },
    "tellico-1": { options: { baseURL: "https://gw.example/v1/node1", apiKey: key } },
    "tellico-1-worker": { options: { baseURL: "https://gw.example/v1/node1", apiKey: key } },
  });
  // The tunnel helper sees the same choice, so it only probes the gateway.
  assert.equal(captured.connection, "gateway");
  assert.equal(captured.gatewayUrl, "https://gw.example/v1");
});

test("--connection gateway refuses to start without a gateway key", t => {
  const f = fixture(t);
  writeFileSync(join(f.installed, "client.env"), "TELLICO_MODE='tunnel'\nTELLICO_GATEWAY_URL='https://gw.example/v1'\n");
  const r = f.run(["serve"], { TELLICO_CONNECTION: "gateway" });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /no gateway API key/);
});

test("--connection tunnel on a gateway install uses loopback ports and api-key.tunnel", t => {
  const f = fixture(t);
  writeFileSync(join(f.installed, "client.env"), "TELLICO_MODE='gateway'\nTELLICO_GATEWAY_URL='https://gw.example/v1'\nTELLICO_QWEN_PORT0='19000'\n");
  const { captured } = f.run(["serve"], { TELLICO_CONNECTION: "tunnel" });
  assert.equal(captured.config.provider["tellico-0"].options.baseURL, "http://127.0.0.1:19000/v1");
  assert.equal(captured.config.provider["tellico-1-worker"].options.baseURL, "http://127.0.0.1:18081/v1");
  assert.equal(captured.config.provider["tellico-1"].options.apiKey, `{file:${join(f.installed, "api-key.tunnel")}}`);
});

test("--connection on the installed mode keeps the installed key file", t => {
  const f = fixture(t);
  writeFileSync(join(f.installed, "client.env"), "TELLICO_MODE='tunnel'\n");
  const { captured } = f.run(["serve"], { TELLICO_CONNECTION: "tunnel" });
  assert.equal(captured.config.provider["tellico-0"].options.apiKey, `{file:${join(f.installed, "api-key")}}`);
});

test("an unknown connection fails before anything starts", t => {
  const r = fixture(t).run(["--connection", "ssh"]);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /unknown connection/);
});

test("every thinking setting reaches the request on OpenCode 1 and 2", () => {
  // OpenCode 2 sends only `extraBody` from model options and variants
  // (measured on 2.0.26); OpenCode 1 sends the keys themselves. Each must
  // carry both, identically, or one release silently loses thinking control.
  for (const [id, provider] of Object.entries(config.provider)) {
    const model = provider.models["qwen3.8-27b-gsq-iq3s"];
    for (const [level, variant] of Object.entries(model.variants)) {
      assert.deepEqual(variant.extraBody?.chat_template_kwargs, variant.chat_template_kwargs, `${id} ${level}`);
    }
    for (const key of ["temperature", "top_p", "parallel_tool_calls", "chat_template_kwargs",
      "reasoning_budget_tokens", "reasoning_budget_message"]) {
      assert.deepEqual(model.options.extraBody[key], model.options[key], `${id} ${key}`);
    }
    // A per-launch config can add a key to the installed model's extraBody
    // but not replace one (measured on 2.0.26), and nested objects are merged
    // key by key. So the model may set preserve_thinking, which --think never
    // touches, but never enable_thinking or reasoning_effort: a default for
    // either would make --think a no-op on OpenCode 2.
    assert.deepEqual(model.options.extraBody.chat_template_kwargs, { preserve_thinking: false }, id);
  }
});

test("every request drops earlier turns' thinking, and every thinking step is capped", () => {
  // Thinking loops (2026-10-14). The template keeps every earlier turn's
  // thinking by default and OpenCode sends it all back, so a loop, once
  // stopped, stayed in the prompt and was copied; and nothing bounded one
  // think. Checked through a real 2.0.26 server: the plain launch, --think,
  // every session variant and the overhead model all send preserve_thinking
  // false, and the work model sends the cap with its message. Workers get
  // half the leads' cap (2026-12-06): they execute a brief the lead has
  // thought through, and a worker given an open question spent seven
  // 8k-token thinks in a row on it.
  for (const [id, provider] of Object.entries(config.provider)) {
    const model = provider.models["qwen3.8-27b-gsq-iq3s"];
    const cap = id.endsWith("-worker") ? 4096 : 8192;
    assert.equal(model.options.extraBody.chat_template_kwargs.preserve_thinking, false, id);
    assert.equal(model.options.extraBody.reasoning_budget_tokens, cap, id);
    assert.equal(model.options.reasoning_budget_tokens, cap, id);
    assert.match(model.options.extraBody.reasoning_budget_message, /take the next concrete step/, id);
    for (const [level, variant] of Object.entries(model.variants)) {
      assert.equal(variant.extraBody.chat_template_kwargs.preserve_thinking, false, `${id} ${level}`);
    }
    assert.equal(provider.models["qwen3.8-27b-gsq-iq3s-quiet"].options.extraBody.chat_template_kwargs.preserve_thinking, false, id);
  }
});

test("every no-thinking path stops at a stray </think>", () => {
  // With thinking off the model sometimes writes its answer, then "</think>",
  // then the answer again (4 of ~70 replays of a real OpenCode request on
  // 2026-10-13; 0 of 40 with this stop). Both spellings, for OpenCode 1 and 2.
  for (const [id, provider] of Object.entries(config.provider)) {
    const off = provider.models["qwen3.8-27b-gsq-iq3s"].variants.off;
    assert.deepEqual(off.stop, ["</think>"], id);
    assert.deepEqual(off.extraBody.stop, ["</think>"], id);
    const quiet = provider.models["qwen3.8-27b-gsq-iq3s-quiet"].options;
    assert.deepEqual(quiet.stop, ["</think>"], id);
    assert.deepEqual(quiet.extraBody.stop, ["</think>"], id);
    // A thinking level clears it explicitly: there the tag is the real end of
    // reasoning, and a launch-level --think off adds the stop to the model,
    // which the session's variant must override (measured on 2.0.26).
    for (const level of ["low", "medium", "xhigh"]) {
      assert.deepEqual(provider.models["qwen3.8-27b-gsq-iq3s"].variants[level].extraBody.stop, [], `${id} ${level}`);
    }
  }
});

test("each provider has a no-thinking twin of the model for session overhead", () => {
  for (const [id, provider] of Object.entries(config.provider)) {
    const model = provider.models["qwen3.8-27b-gsq-iq3s"];
    const quiet = provider.models["qwen3.8-27b-gsq-iq3s-quiet"];
    assert.ok(quiet, id);
    // Same server model and context coupling; only thinking differs.
    assert.equal(quiet.id, "qwen3.8-27b-gsq-iq3s");
    assert.deepEqual(quiet.limit, model.limit);
    // No variants, so a session's variant has nothing to switch back on.
    assert.equal(quiet.variants, undefined);
    assert.equal(quiet.options.chat_template_kwargs.enable_thinking, false);
    assert.equal(quiet.options.extraBody.chat_template_kwargs.enable_thinking, false);
  }
});

test("title, summary, compaction and small_model use the no-thinking model", t => {
  const { captured } = fixture(t).run(["0", "--think", "xhigh"]);
  const quiet = "tellico-0/qwen3.8-27b-gsq-iq3s-quiet";
  assert.equal(captured.config.model, "tellico-0/qwen3.8-27b-gsq-iq3s");
  assert.equal(captured.config.small_model, quiet);
  for (const agent of ["title", "summary", "compaction"]) assert.equal(captured.config.agent[agent].model, quiet);
});

test("--think sets the model-level level on OpenCode 2, where agent variants are not applied", t => {
  const f = fixture(t);
  const { captured } = f.run(["0", "--think", "low"]);
  for (const id of ["tellico-0", "tellico-0-worker", "tellico-1", "tellico-1-worker"]) {
    assert.deepEqual(captured.config.provider[id], {
      models: { "qwen3.8-27b-gsq-iq3s": { options: { extraBody: { chat_template_kwargs: { enable_thinking: true, reasoning_effort: "low", preserve_thinking: false } } } } },
    });
  }
  const off = f.run(["0", "--think", "off"]).captured;
  assert.deepEqual(off.config.provider["tellico-1"].models["qwen3.8-27b-gsq-iq3s"].options.extraBody.chat_template_kwargs, { enable_thinking: false, preserve_thinking: false });
  assert.deepEqual(off.config.provider["tellico-1"].models["qwen3.8-27b-gsq-iq3s"].options.extraBody.stop, ["</think>"]);
  assert.equal(captured.config.provider["tellico-0"].models["qwen3.8-27b-gsq-iq3s"].options.extraBody.stop, undefined);
  // The quiet model is never overridden.
  assert.equal(off.config.provider["tellico-1"].models["qwen3.8-27b-gsq-iq3s-quiet"], undefined);
});

test("OpenCode 1 gets --think through agent variants only", t => {
  const { captured } = fixture(t).run(["0", "--think", "low"], { TELLICO_TEST_MAJOR: "1" });
  assert.equal(captured.config.provider, undefined);
  assert.equal(captured.config.agent["build-tellico-0"].variant, "low");
  // and keeps the plain model for overhead, where compaction-guard applies.
  assert.equal(captured.config.agent.title.model, "tellico-0/qwen3.8-27b-gsq-iq3s");
  assert.equal(captured.config.small_model, "tellico-0/qwen3.8-27b-gsq-iq3s");
});

test("--connection and --think share one provider block", t => {
  const f = fixture(t);
  writeFileSync(join(f.installed, "client.env"), "TELLICO_MODE='tunnel'\nTELLICO_GATEWAY_URL='https://gw.example/v1'\n");
  writeFileSync(join(f.installed, "api-key.gateway"), "k", { mode: 0o600 });
  const { captured } = f.run(["--connection", "gateway", "--think", "xhigh", "serve"]);
  const entry = captured.config.provider["tellico-1-worker"];
  assert.equal(entry.options.baseURL, "https://gw.example/v1/node1");
  assert.equal(entry.models["qwen3.8-27b-gsq-iq3s"].options.extraBody.chat_template_kwargs.reasoning_effort, "xhigh");
});

test("step and thinking overlays extend both primaries but keep worker limits", t => {
  const { captured } = fixture(t).run(["1", "--solo", "--think", "low", "--steps", "100000"]);
  assert.equal(captured.config.default_agent, "build-tellico-1");
  for (const name of ["build-tellico-0", "build-tellico-1", "orchestrate-tellico-0", "orchestrate-tellico-1"]) {
    assert.equal(captured.config.agent[name].steps, 100000);
    assert.equal(captured.config.agent[name].variant, "low");
  }
  for (const name of ["tellico-worker-0", "tellico-worker-1"]) {
    assert.equal(captured.config.agent[name].variant, "low");
    assert.equal(captured.config.agent[name].steps, undefined);
    assert.equal(config.agent[name].steps, 60);
  }
});

test("OpenCode 1 uses its provider environment rather than a v2 config entry", t => {
  const { captured } = fixture(t).run(["0"], { TELLICO_TEST_MAJOR: "1" });
  assert.equal(captured.exa, "1");
  assert.equal(captured.config.websearch, undefined);
});

test("invalid thinking and zero steps fail before any launcher service call", t => {
  const f = fixture(t);
  assert.equal(f.run(["--think", "high"]).status, 2);
  assert.equal(f.run(["--steps", "0"]).status, 2);
});

test("lead can implement and verify directly without enabling arbitrary subagents", () => {
  for (const n of ["0", "1"]) {
    const lead = config.agent["orchestrate-tellico-" + n];
    assert.equal(lead.permission.bash, "allow");
    assert.equal(lead.permission.edit, "allow");
    assert.equal(lead.permission.websearch, "allow");
    assert.equal(lead.permission["*"], undefined);
    assert.equal(lead.permission.task["*"], "deny");
    assert.equal(lead.permission.task["tellico-worker-0"], "allow");
    assert.equal(lead.permission.task["tellico-worker-1"], "allow");
    assert.equal(lead.steps, 200);
    assert.equal(config.agent["build-tellico-" + n].permission.task, "deny");
  }
  for (const provider of Object.values(config.provider)) {
    const model = provider.models["qwen3.8-27b-gsq-iq3s"];
    assert.equal(model.limit.context, 131072);
    assert.equal(model.limit.input, 131072);
    assert.equal(model.variants.medium.chat_template_kwargs.reasoning_effort, "medium");
  }
  assert.equal(config.compaction.reserved, 40000);
});

test("magic-context is on by default, names only its pinned package and turns native compaction off", t => {
  const f = fixture(t);
  for (const launch of [f.run(["0"]), f.run(["0", "--magic-context"]), f.run(["0"], { TELLICO_MAGIC_CONTEXT: "1" })]) {
    assert.equal(launch.status, 0);
    const { plugin, compaction } = launch.captured.config;
    // A runtime plugin list is appended to the file's, and a plugin named in
    // both loads twice, so the three local plugins must not be repeated here.
    assert.equal(plugin.length, 1);
    assert.match(plugin[0], /^@cortexkit\/opencode-magic-context@\d+\.\d+\.\d+$/);
    assert.deepEqual(compaction, { auto: false, prune: false });
  }
  assert.equal(f.run(["0"], { TELLICO_MAGIC_CONTEXT: "maybe" }).status, 2);
});

test("no-magic-context names no plugin, so the installed list is not appended to", t => {
  const f = fixture(t);
  for (const launch of [f.run(["0", "--no-magic-context"]), f.run(["0"], { TELLICO_MAGIC_CONTEXT: "0" })]) {
    assert.equal(launch.status, 0);
    assert.equal(launch.captured.config.plugin, undefined);
    assert.equal(launch.captured.config.compaction, undefined);
  }
});

test("magic-context refuses to start without the plugin's config", t => {
  const f = fixture(t);
  rmSync(join(f.dir, "config/cortexkit/magic-context.jsonc"));
  const result = f.run(["0"]);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /install\.sh --no-start/);
  assert.match(result.stderr, /--no-magic-context/);
  assert.equal(f.run(["0", "--no-magic-context"]).status, 0);
});

test("pi loads the same pinned Magic Context version as opencode-tellico", () => {
  const settings = JSON.parse(readFileSync(join(root, "pi/settings.json"), "utf8"));
  const launcher = readFileSync(join(root, "bin/opencode-tellico"), "utf8");
  const opencodeVersion = launcher.match(/@cortexkit\/opencode-magic-context@(\d+\.\d+\.\d+)/)[1];
  // Both processes share one database, and mismatched versions on it block
  // each other's migrations.
  assert.deepEqual(settings.packages, [`npm:@cortexkit/pi-magic-context@${opencodeVersion}`]);
});

test("the magic-context template points its historian at worker providers without thinking", () => {
  const text = readFileSync(join(root, "config/magic-context.jsonc"), "utf8")
    .split("\n").filter(line => !/^\s*\/\//.test(line)).join("\n");
  const mc = JSON.parse(text);
  const entries = [mc.historian.opencode.model, ...mc.historian.opencode.fallback_models];
  assert.equal(entries.length, 2);
  for (const entry of entries) {
    const [provider, modelID] = entry.model.split("/");
    assert.match(provider, /^tellico-[01]-worker$/);
    const model = config.provider[provider].models[modelID];
    assert.equal(model.variants[entry.variant].chat_template_kwargs.enable_thinking, false);
  }
  const piModels = JSON.parse(readFileSync(join(root, "pi/models.json"), "utf8"));
  const piEntries = [mc.historian.pi.model, ...mc.historian.pi.fallback_models];
  assert.deepEqual(piEntries.map(entry => entry.model.split("/")[0]), ["tellico-1", "tellico-0"]);
  for (const entry of piEntries) {
    const [provider, modelID] = entry.model.split("/");
    assert.ok(piModels.providers[provider].models.some(model => model.id === modelID));
    assert.equal(entry.thinking_level, "off");
  }
  assert.equal(mc.embedding.provider, "off");
  assert.equal(mc.prompt_surface.default, "light");
  assert.equal(mc.auto_update, false);
  assert.equal(mc.dreamer, undefined);
});

// --- remote control ----------------------------------------------------------

function clientEnv(f, fields) {
  writeFileSync(join(f.installed, "client.env"),
    Object.entries(fields).map(([key, value]) => `${key}='${value}'\n`).join(""));
}

test("remote control is off unless asked for, and a device without a gateway key still launches", t => {
  const f = fixture(t);
  assert.equal(f.run(["0"]).captured.remoteControl, "0");
  // Asked for, but this device has no gateway key: it launches anyway, off.
  const launch = f.run(["0", "--remote-control"]);
  assert.equal(launch.status, 0);
  assert.equal(launch.captured.remoteControl, "0");
  assert.match(launch.stderr, /remote control needs a gateway key/);
});

test("on a gateway install it signs in with the installed key and derives the relay from the gateway", t => {
  const f = fixture(t);
  clientEnv(f, { TELLICO_MODE: "gateway", TELLICO_GATEWAY_URL: "https://gw.example/v1" });
  writeFileSync(join(f.installed, "api-key"), "sk-tellico-user\n");
  const { captured } = f.run(["0", "--remote-control"]);
  assert.equal(captured.remoteControl, "1");
  assert.equal(captured.relayUrl, "https://gw.example/tellico");
  assert.equal(captured.relayKeyFile, join(f.installed, "api-key"));
});

test("on a tunnel install it uses the gateway key, never the cluster key", t => {
  const f = fixture(t);
  clientEnv(f, { TELLICO_MODE: "tunnel", TELLICO_GATEWAY_URL: "https://gw.example/v1" });
  writeFileSync(join(f.installed, "api-key"), "cluster-key\n");
  assert.equal(f.run(["0", "--remote-control"]).captured.remoteControl, "0");
  writeFileSync(join(f.installed, "api-key.gateway"), "sk-tellico-user\n");
  const { captured } = f.run(["0", "--remote-control"]);
  assert.equal(captured.remoteControl, "1");
  assert.equal(captured.relayKeyFile, join(f.installed, "api-key.gateway"));
});

test("the device's recorded choice applies, and the flag or environment overrides it for one launch", t => {
  const f = fixture(t);
  clientEnv(f, { TELLICO_MODE: "gateway", TELLICO_GATEWAY_URL: "https://gw.example/v1", TELLICO_REMOTE_CONTROL: "1" });
  writeFileSync(join(f.installed, "api-key"), "sk-tellico-user\n");
  assert.equal(f.run(["0"]).captured.remoteControl, "1");
  assert.equal(f.run(["0", "--no-remote-control"]).captured.remoteControl, "0");
  assert.equal(f.run(["0"], { TELLICO_REMOTE_CONTROL: "0" }).captured.remoteControl, "0");
  // serve, which the VS Code extension runs, follows the same choice.
  assert.equal(f.run(["serve", "--port", "4123"]).captured.remoteControl, "1");
});

test("TELLICO_RELAY_URL points remote control at another relay", t => {
  const f = fixture(t);
  clientEnv(f, { TELLICO_MODE: "gateway", TELLICO_GATEWAY_URL: "https://gw.example/v1" });
  writeFileSync(join(f.installed, "api-key"), "sk-tellico-user\n");
  const { captured } = f.run(["0", "--remote-control"], { TELLICO_RELAY_URL: "https://relay.example/tellico" });
  assert.equal(captured.relayUrl, "https://relay.example/tellico");
});

test("every install registers the remote-control plugin, which is inert until the launcher turns it on", () => {
  assert.ok(config.plugin.includes("__TELLICO_PLUGIN_DIR__/remote-control"));
});

// t3code switches every turn to the agent named "build" and has no agent
// picker, so its server redefines build as build-tellico. These fields are
// copied by hand in bin/opencode-tellico; this keeps the copy in step.
test("TELLICO_T3CODE makes the built-in build agent build-tellico on the lead node", t => {
  const f = fixture(t);
  const { captured, status } = f.run(["serve", "--hostname=127.0.0.1", "--port=4123"], { TELLICO_T3CODE: "1" });
  assert.equal(status, 0);
  const build = captured.config.agent.build;
  const tellico = config.agent["build-tellico-1"];
  for (const field of ["model", "variant", "temperature", "top_p", "steps"]) {
    assert.deepEqual(build[field], tellico[field], field);
  }
  assert.equal(tellico.prompt, "{file:./prompts/build.md}");
  assert.equal(build.prompt, `{file:${join(f.installed, "prompts/build.md")}}`);
  // Only the denies: an agent-level allow would override t3code's approval modes.
  assert.deepEqual(build.permission, { task: tellico.permission.task, doom_loop: tellico.permission.doom_loop });
  assert.equal(captured.config.agent["build-tellico-1"], undefined);
  assert.deepEqual(captured.args, ["serve", "--hostname=127.0.0.1", "--port=4123"]);
});

test("the t3code build agent takes --think and --steps, and is absent without TELLICO_T3CODE", t => {
  const f = fixture(t);
  const build = f.run(["0", "--think", "low", "--steps", "50", "serve"], { TELLICO_T3CODE: "1" }).captured.config.agent.build;
  assert.equal(build.model, "tellico-0/qwen3.8-27b-gsq-iq3s");
  assert.equal(build.variant, "low");
  assert.equal(build.steps, 50);
  assert.equal(f.run(["serve"]).captured.config.agent.build, undefined);
});

test("--version answers without touching the tunnel", t => {
  const f = fixture(t);
  writeFileSync(join(f.dir, "bin/tellico-qwen-tunnel"), "#!/bin/sh\necho tunnel touched >&2\nexit 1\n", { mode: 0o755 });
  const { status, captured, stderr } = f.run(["--version"]);
  assert.equal(status, 0, stderr);
  assert.deepEqual(captured.args, ["--version"]);
  assert.equal(captured.config, null);
});

// The Tellico servers load the Qwen3.8-27B vision projector (since
// 2026-11-03), so an agent reads its own screenshots with the read tool and
// OpenCode attaches the picture. Declared text-only, OpenCode would leave the
// image out and tell the model it cannot see it.
test("every Tellico model is declared to take images", () => {
  const models = Object.entries(config.provider)
    .filter(([name]) => name.startsWith("tellico"))
    .flatMap(([, provider]) => Object.values(provider.models));
  assert.equal(models.length, 8);
  for (const model of models) {
    assert.deepEqual(model.modalities, { input: ["text", "image"], output: ["text"] });
  }
});

// --frontier puts a hosted model in the lead and keeps the Qwen workers.
test("frontier-tellico is a full agent that may dispatch only the two workers", () => {
  const lead = config.agent["frontier-tellico"];
  assert.equal(lead.mode, "primary");
  assert.equal(lead.model, "openai/gpt-6.1-terra");
  assert.equal(lead.prompt, "{file:./prompts/frontier.md}");
  assert.equal(lead.steps, 200);
  // No variant: the launcher's model-level reasoning effort is the one
  // default (TELLICO_FRONTIER_EFFORT), so t3code gets it too. No
  // temperature a reasoning model may reject.
  assert.equal(lead.variant, undefined);
  assert.equal(lead.temperature, undefined);
  // Since 2026-12-06 it reads, edits and runs things like any agent and uses
  // the workers when they help; its permissions are the Qwen orchestrator's.
  assert.equal(lead.permission.edit, "allow");
  assert.deepEqual(lead.permission, config.agent["orchestrate-tellico-0"].permission);
});

test("--frontier opens on frontier-tellico, with overhead on the local quiet model", t => {
  const { captured, status } = fixture(t).run(["0", "--frontier"]);
  assert.equal(status, 0);
  assert.equal(captured.config.default_agent, "frontier-tellico");
  assert.equal(captured.config.agent["frontier-tellico"], undefined);
  assert.equal(captured.config.small_model, "tellico-0/qwen3.8-27b-gsq-iq3s-quiet");
  assert.equal(captured.config.agent.compaction.model, "tellico-0/qwen3.8-27b-gsq-iq3s-quiet");
  assert.equal(captured.background, "false");
});

// frontier-tellico can carry any model (tab, the VS Code picker, t3code), so
// the usual frontier models are capped -- but a provider block alone makes
// OpenCode list that provider in every picker, so only credentialed ones.
// frontier-tellico can carry any model (tab, the VS Code picker, t3code), so
// the usual frontier models are capped -- but a provider block alone makes
// OpenCode list that provider in every picker, so only credentialed ones.
test("frontier models are capped at the Qwen window, for providers this device can reach", t => {
  const qwen = config.provider["tellico-0"].models["qwen3.8-27b-gsq-iq3s"].limit;
  const f = fixture(t);
  const hosted = provider => Object.fromEntries(Object.entries(provider).filter(([id]) => !id.startsWith("tellico-")));
  assert.deepEqual(hosted(f.run(["0"]).captured.config.provider), {});
  const keyed = hosted(f.run(["0"], { OPENAI_API_KEY: "k" }).captured.config.provider);
  assert.deepEqual(Object.keys(keyed), ["openai"]);
  assert.deepEqual(Object.keys(keyed.openai.models).sort(), ["gpt-6.1-sol", "gpt-6.1-terra"]);
  for (const model of Object.values(keyed.openai.models)) {
    assert.deepEqual(model.limit, qwen);
    // The lead's effort as a model-level default: t3code sends no variant.
    assert.deepEqual(model.options, { reasoningEffort: "high" });
  }
  // A ChatGPT sign-in is an "openai" entry in OpenCode's credential store.
  const data = join(f.dir, "data");
  mkdirSync(join(data, "opencode"), { recursive: true });
  writeFileSync(join(data, "opencode", "auth.json"), JSON.stringify({ openai: { type: "oauth" } }));
  const signedIn = hosted(f.run(["0"], { XDG_DATA_HOME: data, TELLICO_FRONTIER_EFFORT: "xhigh" }).captured.config.provider);
  assert.equal(signedIn.openai.models["gpt-6.1-sol"].options.reasoningEffort, "xhigh");
  // OpenCode 2.2.5 keeps sign-ins in its database, not auth.json.
  const dbData = join(f.dir, "dbdata");
  mkdirSync(join(dbData, "opencode"), { recursive: true });
  const made = spawnSync("python3", ["-I", "-c", "import sqlite3,sys; d=sqlite3.connect(sys.argv[1]); "
    + "d.execute('create table credential (id text, integration_id text, label text, value text, active integer)'); "
    + "d.execute(\"insert into credential values ('c1', 'openai', 'OpenAI', 'secret-token', 1)\"); d.commit()",
    join(dbData, "opencode", "opencode.db")]);
  assert.equal(made.status, 0);
  const fromDb = hosted(f.run(["0"], { XDG_DATA_HOME: dbData }).captured.config.provider);
  assert.deepEqual(Object.keys(fromDb.openai.models).sort(), ["gpt-6.1-sol", "gpt-6.1-terra"]);
  assert.equal(f.run(["serve"], { XDG_DATA_HOME: dbData, TELLICO_T3CODE: "frontier" }).captured.config.model,
    "openai/gpt-6.1-terra");
  // An explicit choice is capped even without a credential we can see.
  const explicit = f.run(["--frontier"]).captured.config.provider;
  assert.deepEqual(Object.keys(explicit.openai.models), ["gpt-6.1-terra"]);
  const other = f.run(["--frontier-model", "anthropic/claude-x"]).captured.config.provider;
  assert.deepEqual(other.anthropic.models["claude-x"], { limit: qwen });  // Effort is OpenAI-only.
  const own = f.run(["0"], { XDG_DATA_HOME: data, TELLICO_FRONTIER_CAP: "openai/gpt-7 bad 'x/y\"" }).captured.config.provider;
  // The lead's own model is always capped; the list adds to it.
  assert.deepEqual(Object.keys(own.openai.models).sort(), ["gpt-6.1-terra", "gpt-7"]);
  assert.equal(f.run(["0"], { TELLICO_FRONTIER_EFFORT: "high'" }).status, 2);
});

test("--frontier-model and TELLICO_FRONTIER_MODEL repoint the lead, and run uses it", t => {
  const f = fixture(t);
  const viaFlag = f.run(["--frontier-model", "openrouter/openai/gpt-6.1-sol"]).captured.config;
  assert.equal(viaFlag.default_agent, "frontier-tellico");
  assert.equal(viaFlag.agent["frontier-tellico"].model, "openrouter/openai/gpt-6.1-sol");
  assert.ok(viaFlag.provider.openrouter.models["openai/gpt-6.1-sol"].limit);
  const run = f.run(["--frontier", "run", "hi"], { TELLICO_FRONTIER_MODEL: "openai/gpt-6.1-sol" }).captured;
  assert.deepEqual(run.args, ["run", "--standalone", "--model", "openai/gpt-6.1-sol", "hi"]);
  assert.deepEqual(f.run(["--frontier", "run", "hi"]).captured.args.slice(2, 4), ["--model", "openai/gpt-6.1-terra"]);
  assert.equal(f.run(["run", "hi"]).captured.args[3], "tellico-1/qwen3.8-27b-gsq-iq3s");
  assert.equal(f.run([], { TELLICO_FRONTIER: "1" }).captured.config.default_agent, "frontier-tellico");
});

test("--frontier takes --steps but not --think, and shares the provider block", t => {
  const f = fixture(t);
  writeFileSync(join(f.installed, "client.env"), "TELLICO_MODE='tunnel'\nTELLICO_GATEWAY_URL='https://gw.example/v1'\n");
  writeFileSync(join(f.installed, "api-key.gateway"), "k", { mode: 0o600 });
  const { captured } = f.run(["--frontier", "--think", "low", "--steps", "500", "--connection", "gateway"]);
  const lead = captured.config.agent["frontier-tellico"];
  assert.deepEqual(lead, { steps: 500 });
  assert.equal(captured.config.agent["tellico-worker-0"].variant, "low");
  assert.equal(captured.config.provider["tellico-0-worker"].options.baseURL, "https://gw.example/v1/node0");
  assert.ok(captured.config.provider.openai.models["gpt-6.1-terra"].limit);
});

test("a frontier model that is not provider/model is refused before launch", t => {
  const f = fixture(t);
  for (const model of ["claude-sonnet-5-5", "/x", "x/", 'a/b"c', "a/b c"]) {
    assert.equal(f.run(["--frontier-model", model]).status, 2, model);
  }
  assert.equal(f.run([], { TELLICO_FRONTIER: "maybe" }).status, 2);
});

test("the launcher's frontier default is the model the config gives the agent", () => {
  const launcher = readFileSync(join(root, "bin/opencode-tellico"), "utf8");
  assert.match(launcher, new RegExp(`^frontier_default=${config.agent["frontier-tellico"].model}$`, "m"));
});

test("TELLICO_T3CODE=frontier makes t3code's build agent the frontier lead", t => {
  const f = fixture(t);
  const { captured, status } = f.run(["serve"], { TELLICO_T3CODE: "frontier" });
  assert.equal(status, 0);
  const build = captured.config.agent.build;
  const lead = config.agent["frontier-tellico"];
  assert.equal(build.model, lead.model);
  assert.equal(build.prompt, `{file:${join(f.installed, "prompts/frontier.md")}}`);
  assert.deepEqual(build.permission, { task: lead.permission.task, doom_loop: "deny" });
  assert.equal(build.variant, undefined);
  // No credential: the picker keeps opening on the local model.
  assert.equal(captured.config.model, "tellico-1/qwen3.8-27b-gsq-iq3s");
  const keyed = f.run(["serve"], { TELLICO_T3CODE: "frontier", OPENAI_API_KEY: "k" }).captured.config;
  assert.equal(keyed.model, "openai/gpt-6.1-terra");
  const sol = f.run(["serve"], { TELLICO_T3CODE: "frontier", TELLICO_FRONTIER_MODEL: "openai/gpt-6.1-sol", OPENAI_API_KEY: "k" }).captured.config;
  assert.equal(sol.agent.build.model, "openai/gpt-6.1-sol");
  assert.equal(sol.model, "openai/gpt-6.1-sol");
});

test("the frontier lead's former edit guard is gone from the config", () => {
  assert.ok(!config.plugin.some(p => p.includes("frontier-guard")));
});

// Workers think at medium by default (xhigh until 2026-12-06). On OpenCode 2 a session opened directly
// on a worker agent (the Claude/Codex bridge's "run --agent") does not apply
// the agent's variant, so the worker providers carry the level as well.
test("workers think at medium unless --think or TELLICO_WORKER_THINK say otherwise", t => {
  const f = fixture(t);
  const kwargs = (captured, provider) =>
    captured.config.provider[provider].models["qwen3.8-27b-gsq-iq3s"].options.extraBody.chat_template_kwargs;
  // No installed variant: on 2.2.5 it would outrank the per-launch level
  // below and pin a dispatched worker there whatever --think says.
  for (const n of ["0", "1"]) assert.equal(config.agent["tellico-worker-" + n].variant, undefined);
  const plain = f.run(["0"]).captured;
  assert.equal(kwargs(plain, "tellico-1-worker").reasoning_effort, "medium");
  assert.equal(plain.config.agent["tellico-worker-0"].variant, "medium");
  assert.equal(plain.config.provider["tellico-0"], undefined);  // The lead keeps its own default.
  const low = f.run(["0"], { TELLICO_WORKER_THINK: "low" }).captured;
  assert.equal(kwargs(low, "tellico-0-worker").reasoning_effort, "low");
  assert.equal(low.config.agent["tellico-worker-1"].variant, "low");
  const all = f.run(["0", "--think", "off"]).captured;
  assert.equal(kwargs(all, "tellico-0-worker").enable_thinking, false);
  assert.deepEqual(all.config.provider["tellico-0-worker"].models["qwen3.8-27b-gsq-iq3s"].options.extraBody.stop, ["</think>"]);
  assert.equal(kwargs(all, "tellico-0").enable_thinking, false);
  const v1 = f.run(["0"], { TELLICO_TEST_MAJOR: "1" }).captured.config;
  assert.equal(v1.provider, undefined);
  assert.equal(v1.agent["tellico-worker-0"].variant, "medium");
  assert.equal(f.run(["0"], { TELLICO_WORKER_THINK: "high" }).status, 2);
});

// "run --agent tellico-worker-N" is how the Claude/Codex bridge starts a
// worker. The launcher's own --model would put it on the lead's provider
// (no worker header for the gateway), and on 2.2.5 only the session variant
// in "provider/model#variant" reliably sets its thinking level.
test("a run opened on a worker gets the worker provider and the workers' level", t => {
  const f = fixture(t);
  const model = args => args[args.indexOf("--model") + 1];
  assert.equal(model(f.run(["0", "run", "--agent", "tellico-worker-1", "hi"]).captured.args),
    "tellico-1-worker/qwen3.8-27b-gsq-iq3s#medium");
  assert.equal(model(f.run(["0", "--think", "low", "run", "--agent=tellico-worker-0", "hi"]).captured.args),
    "tellico-0-worker/qwen3.8-27b-gsq-iq3s#low");
  assert.equal(model(f.run(["run", "--agent", "tellico-worker-0", "hi"], { TELLICO_WORKER_THINK: "off" }).captured.args),
    "tellico-0-worker/qwen3.8-27b-gsq-iq3s#off");
  // Another agent keeps its own model; an explicit --model is the user's.
  assert.equal(f.run(["run", "--agent", "frontier-tellico", "hi"]).captured.args.indexOf("--model"), -1);
  const own = f.run(["run", "--agent", "tellico-worker-1", "--model", "x/y", "hi"]).captured.args;
  assert.equal(own.filter(a => a === "--model").length, 1);
  assert.equal(model(own), "x/y");
});

// The bridge used to refresh tellico-savings' ledger; with the frontier lead
// in OpenCode, the launcher does it, in the background, at most every 10 min.
test("a launch refreshes the savings ledger in the background, throttled", async t => {
  const f = fixture(t);
  const marker = join(f.dir, "savings-ran");
  mkdirSync(join(f.installed, "savings"), { recursive: true });
  writeFileSync(join(f.installed, "savings", "tellico_savings.py"),
    `open(${JSON.stringify(marker)}, "a").write("ran\\n")\n`);
  const state = join(f.dir, "state");
  const env = { XDG_STATE_HOME: state, HOME: f.dir };
  const runs = () => existsSync(marker) ? readFileSync(marker, "utf8").split("\n").filter(Boolean).length : 0;
  const settle = () => new Promise(resolve => setTimeout(resolve, 1500));
  f.run(["0"], { ...env, TELLICO_SAVINGS_AUTO: "0" });
  await settle();
  assert.equal(runs(), 0);
  f.run(["0"], env);
  await settle();
  assert.equal(runs(), 1);
  // A fresh ledger means it ran in the last ten minutes: skip.
  mkdirSync(join(state, "tellico-qwen"), { recursive: true });
  writeFileSync(join(state, "tellico-qwen", "savings-ledger.json"), "{}");
  f.run(["0"], env);
  await settle();
  assert.equal(runs(), 1);
});
