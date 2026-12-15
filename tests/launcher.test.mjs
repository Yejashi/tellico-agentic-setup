import assert from "node:assert/strict";
import { test } from "node:test";
import { copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, writeFileSync } from "node:fs";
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
tuiConfig: process.env.OPENCODE_TUI_CONFIG,
lead: process.env.TELLICO_LEAD_NODE,
connection: process.env.TELLICO_CONNECTION,
gatewayUrl: process.env.TELLICO_CONNECTION_GATEWAY_URL,
remoteControl: process.env.TELLICO_REMOTE_CONTROL,
relayUrl: process.env.TELLICO_RELAY_URL,
relayKeyFile: process.env.TELLICO_RELAY_KEY_FILE,
cli: process.env.OPENCODE_CLI_CONFIG_CONTENT,
configDir: process.env.OPENCODE_CONFIG_DIR,
noClaudeSkills: process.env.OPENCODE_DISABLE_CLAUDE_CODE_SKILLS,
env: Object.fromEntries(["PAGER","GIT_PAGER","GIT_EDITOR","EDITOR","PIP_PROGRESS_BAR","TQDM_DISABLE","NO_COLOR","npm_config_yes","DEBIAN_FRONTEND","CI"]
  .map(name => [name, process.env[name]]))
}));`);
  writeFileSync(join(bin, "opencode"), '#!/bin/sh\nexec "$TELLICO_TEST_NODE" "$TELLICO_TEST_CAPTURE" "$@"\n', { mode: 0o755 });
  const env = { PATH: bin + ":" + process.env.PATH, XDG_CONFIG_HOME: configHome,
    TELLICO_TEST_MAJOR: "2", TELLICO_TEST_NODE: process.execPath,
    TELLICO_TEST_CAPTURE: capture };
  return {
    dir,
    configHome,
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

test("default launch opens on build-tellico and keeps medium", t => {
  const { captured, status } = fixture(t).run();
  assert.equal(status, 0);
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

test("a one-shot run names the lead model with its thinking level as the session variant", t => {
  const f = fixture(t);
  // A --model without "#variant" drops the agent's own variant (2.5.0).
  assert.deepEqual(f.run(["0", "run", "Review this repository"]).captured.args, ["run", "--standalone", "--model",
    "tellico-0/qwen3.8-27b-gsq-iq3s#medium", "Review this repository"]);
  const low = f.run(["1", "--think", "low", "run", "hi"]).captured.args;
  assert.equal(low[low.indexOf("--model") + 1], "tellico-1/qwen3.8-27b-gsq-iq3s#low");
});

test("serve starts a private API server with the session config", t => {
  const { captured, status } = fixture(t).run(["0", "--orchestrate", "--think", "low", "serve",
    "--hostname", "127.0.0.1", "--port", "4123"]);
  assert.equal(status, 0);
  // No --standalone: plain serve is already private, only --service is shared.
  assert.deepEqual(captured.args, ["serve", "--hostname", "127.0.0.1", "--port", "4123"]);
  assert.equal(captured.config.default_agent, "orchestrate-tellico-0");
  assert.equal(captured.config.provider["tellico-1-worker"].models["qwen3.8-27b-gsq-iq3s"]
    .options.extraBody.chat_template_kwargs.reasoning_effort, "low");
  assert.equal(captured.config.websearch.provider, "tavily");
});

test("OpenCode 1 is refused with the upgrade command; an unreadable version is let through", t => {
  const f = fixture(t);
  const old = f.run(["0"], { TELLICO_TEST_MAJOR: "1" });
  assert.notEqual(old.status, 0);
  assert.match(old.stderr, /OpenCode 1 is no longer supported/);
  assert.match(old.stderr, /opencode upgrade --major/);
  assert.equal(f.run(["serve"], { TELLICO_TEST_MAJOR: "1" }).status, 1);
  // --version still answers, for t3code's probe.
  assert.equal(f.run(["--version"], { TELLICO_TEST_MAJOR: "1" }).status, 0);
  assert.equal(f.run(["0"], { TELLICO_TEST_MAJOR: "" }).status, 0);
});

test("no OpenCode 1 TUI config is set, and the subagent panel rides the CLI overlay", t => {
  const f = fixture(t);
  mkdirSync(join(f.installed, "plugins/tui-v2/subagents"), { recursive: true });
  writeFileSync(join(f.installed, "plugins/tui-v2/subagents/tui.js"), "export default {};\n");
  writeFileSync(join(f.installed, "tui.json"), "{}\n");  // left over from an older install
  const { captured } = f.run(["0"], { OPENCODE_TUI_CONFIG: "" });
  assert.equal(captured.tuiConfig, "");
  assert.deepEqual(JSON.parse(captured.cli), { plugins: ["kept-user-plugin"] });
});

test("TELLICO_WEBSEARCH=off removes the tool, other values name the provider", t => {
  const f = fixture(t);
  assert.equal(f.run(["0"], { TELLICO_WEBSEARCH: "off" }).captured.config.websearch, false);
  assert.deepEqual(f.run(["0"], { TELLICO_WEBSEARCH: "exa" }).captured.config.websearch, { provider: "exa" });
  assert.equal(f.run(["0"], { TELLICO_WEBSEARCH: "google" }).status, 2);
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

test("every request setting travels as extraBody, the only form OpenCode 2 sends", () => {
  // A v1-style key in model options or a variant becomes an AI SDK setting,
  // which the openai-compatible route never sends (measured on 2.0.26), so
  // each holds extraBody and nothing else.
  for (const [id, provider] of Object.entries(config.provider)) {
    for (const [modelID, model] of Object.entries(provider.models)) {
      assert.deepEqual(Object.keys(model.options), ["extraBody"], `${id} ${modelID}`);
      for (const [level, variant] of Object.entries(model.variants || {})) {
        assert.deepEqual(Object.keys(variant), ["extraBody"], `${id} ${modelID} ${level}`);
      }
    }
    const model = provider.models["qwen3.8-27b-gsq-iq3s"];
    for (const key of ["temperature", "top_p", "parallel_tool_calls", "chat_template_kwargs",
      "reasoning_budget_tokens", "reasoning_budget_message"]) {
      assert.ok(key in model.options.extraBody, `${id} ${key}`);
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
  // false, and the work model sends the cap with its message.
  for (const [id, provider] of Object.entries(config.provider)) {
    const model = provider.models["qwen3.8-27b-gsq-iq3s"];
    assert.equal(model.options.extraBody.chat_template_kwargs.preserve_thinking, false, id);
    assert.equal(model.options.extraBody.reasoning_budget_tokens, 8192, id);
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
  // 2026-10-13; 0 of 40 with this stop).
  for (const [id, provider] of Object.entries(config.provider)) {
    const off = provider.models["qwen3.8-27b-gsq-iq3s"].variants.off;
    assert.deepEqual(off.extraBody.stop, ["</think>"], id);
    const quiet = provider.models["qwen3.8-27b-gsq-iq3s-quiet"].options;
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
    assert.equal(quiet.options.extraBody.chat_template_kwargs.enable_thinking, false);
  }
});

test("title, summary, compaction and small_model use the no-thinking model", t => {
  // The only thing that keeps them from thinking: the installed config no
  // longer gives these agents options of their own (a v1-style options
  // object is never sent).
  for (const agent of ["title", "summary", "compaction"]) assert.equal(config.agent[agent], undefined);
  const { captured } = fixture(t).run(["0", "--think", "xhigh"]);
  const quiet = "tellico-0/qwen3.8-27b-gsq-iq3s-quiet";
  assert.equal(captured.config.model, "tellico-0/qwen3.8-27b-gsq-iq3s");
  assert.equal(captured.config.small_model, quiet);
  for (const agent of ["title", "summary", "compaction"]) assert.equal(captured.config.agent[agent].model, quiet);
});

test("--think sets the model-level level on every provider", t => {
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
    // A per-launch variant is applied only beside the agent's own model
    // (2.5.0); a bare one is dropped and the installed medium stays.
    assert.equal(captured.config.agent[name].variant, "low");
    assert.equal(captured.config.agent[name].model, config.agent[name].model);
  }
  for (const name of ["tellico-worker-0", "tellico-worker-1"]) {
    // A worker's level is its provider's extraBody; an agent variant would outrank it.
    assert.equal(captured.config.agent[name], undefined);
    assert.equal(config.agent[name].steps, 200);
  }
  const plain = fixture(t).run(["0"]).captured.config.agent;
  assert.equal(plain["build-tellico-0"], undefined);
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
    assert.equal(model.limit.context, 172032);
    assert.equal(model.limit.input, 172032);
    assert.equal(model.variants.medium.extraBody.chat_template_kwargs.reasoning_effort, "medium");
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

test("Magic Context is pinned to 0.49.143, the first release that works on OpenCode 2.5", () => {
  // 0.47.0's historian returned nothing on 2.5.0 and woke the lead repeatedly.
  const launcher = readFileSync(join(root, "bin/opencode-tellico"), "utf8");
  assert.deepEqual(launcher.match(/@cortexkit\/opencode-magic-context@[\d.]+/g),
    ["@cortexkit/opencode-magic-context@0.49.143"]);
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
    assert.equal(model.variants[entry.variant].extraBody.chat_template_kwargs.enable_thinking, false);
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
  // On llama.cpp a slot keeps its prompt until it is needed, so a cache
  // time-to-live only makes the plugin rewrite history on a timer.
  assert.equal(mc.cache_ttl, "never");
  assert.equal(mc.execute_threshold_percentage, 70);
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
  // The same shared core as every Tellico agent; plugins/tellico-roles adds
  // build-tellico's role tail to "build" under TELLICO_T3CODE.
  assert.equal(tellico.prompt, "{file:./prompts/core.md}");
  assert.equal(build.prompt, `{file:${join(f.installed, "prompts/core.md")}}`);
  // Only the denies: an agent-level allow would override t3code's approval modes.
  const denies = Object.fromEntries(Object.entries(tellico.permission).filter(([, rule]) => rule === "deny"));
  assert.deepEqual(build.permission, denies);
  assert.equal(build.permission.execute, "deny");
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

const TELLICO_AGENTS = ["build-tellico-0", "build-tellico-1", "orchestrate-tellico-0",
  "orchestrate-tellico-1", "tellico-worker-0", "tellico-worker-1"];

test("the lean prompt set, the default, leaves every agent on the installed core", t => {
  const f = fixture(t);
  for (const launch of [f.run(["0"]), f.run(["0", "--prompt-set", "lean"]), f.run(["0"], { TELLICO_PROMPT_SET: "lean" })]) {
    assert.equal(launch.status, 0, launch.stderr);
    for (const id of TELLICO_AGENTS) assert.equal(launch.captured.config.agent[id]?.prompt, undefined, id);
  }
});

test("the full prompt set gives all six agents and t3code's build one identical prompt", t => {
  const f = fixture(t);
  const want = `{file:${join(f.installed, "prompts/core.md")}}\n\n{file:${join(f.installed, "prompts/core-extended.md")}}`;
  for (const launch of [
    f.run(["0", "--prompt-set", "full", "serve"], { TELLICO_T3CODE: "1" }),
    f.run(["1", "--think", "low", "--steps", "40", "serve"], { TELLICO_PROMPT_SET: "full", TELLICO_T3CODE: "1" }),
  ]) {
    assert.equal(launch.status, 0, launch.stderr);
    const agents = launch.captured.config.agent;
    for (const id of [...TELLICO_AGENTS, "build"]) assert.equal(agents[id].prompt, want, id);
  }
  // The other per-launch settings ride in the same entry, and workers get
  // only the prompt.
  const tuned = f.run(["1", "--prompt-set", "full", "--think", "low", "--steps", "40"]).captured.config.agent;
  assert.equal(tuned["build-tellico-1"].variant, "low");
  assert.equal(tuned["build-tellico-1"].steps, 40);
  assert.deepEqual(Object.keys(tuned["tellico-worker-0"]), ["prompt"]);
});

test("an unknown prompt set is refused", t => {
  const f = fixture(t);
  assert.equal(f.run(["0", "--prompt-set", "huge"]).status, 2);
  assert.equal(f.run(["0"], { TELLICO_PROMPT_SET: "extended" }).status, 2);
  assert.equal(f.run(["0", "--prompt-set"]).status, 2);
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

// The frontier lead was removed on 2026-12-15. Its flags are refused rather
// than passed through to OpenCode, and nothing of it is left in a session.
test("the removed frontier lead leaves no agent, plugin or flag behind", t => {
  const f = fixture(t);
  assert.equal(config.agent["frontier-tellico"], undefined);
  assert.ok(!config.plugin.some(p => p.includes("frontier")));
  assert.equal(f.run(["--frontier"]).status, 2);
  assert.equal(f.run(["0", "--frontier-model", "openai/x"]).status, 2);
  // A t3code instance still set to the retired mode gets no build override.
  const old = f.run(["serve"], { TELLICO_T3CODE: "frontier" }).captured.config;
  assert.equal(old.agent.build, undefined);
  assert.equal(old.model, "tellico-1/qwen3.8-27b-gsq-iq3s");
  assert.equal(old.provider?.openai, undefined);
  assert.equal(f.run(["run", "hi"]).captured.args[3], "tellico-1/qwen3.8-27b-gsq-iq3s#medium");
});

// Workers think at xhigh by default, carried by the worker providers.
test("workers think at xhigh unless --think or TELLICO_WORKER_THINK say otherwise", t => {
  const f = fixture(t);
  const kwargs = (captured, provider) =>
    captured.config.provider[provider].models["qwen3.8-27b-gsq-iq3s"].options.extraBody.chat_template_kwargs;
  // No installed variant: it would outrank the per-launch level below and
  // pin a dispatched worker there whatever --think says.
  for (const n of ["0", "1"]) assert.equal(config.agent["tellico-worker-" + n].variant, undefined);
  const plain = f.run(["0"]).captured;
  assert.equal(kwargs(plain, "tellico-1-worker").reasoning_effort, "xhigh");
  assert.equal(plain.config.agent["tellico-worker-0"], undefined);
  assert.equal(plain.config.provider["tellico-0"], undefined);  // The lead keeps its own default.
  const low = f.run(["0"], { TELLICO_WORKER_THINK: "low" }).captured;
  assert.equal(kwargs(low, "tellico-0-worker").reasoning_effort, "low");
  const all = f.run(["0", "--think", "off"]).captured;
  assert.equal(kwargs(all, "tellico-0-worker").enable_thinking, false);
  assert.deepEqual(all.config.provider["tellico-0-worker"].models["qwen3.8-27b-gsq-iq3s"].options.extraBody.stop, ["</think>"]);
  assert.equal(kwargs(all, "tellico-0").enable_thinking, false);
  assert.equal(f.run(["0"], { TELLICO_WORKER_THINK: "high" }).status, 2);
});

// "run --agent tellico-worker-N" starts a worker by hand. The launcher's
// own --model would put it on the lead's provider
// (no worker header for the gateway), and only the session variant in
// "provider/model#variant" reliably sets its thinking level.
test("a run opened on a worker gets the worker provider and the workers' level", t => {
  const f = fixture(t);
  const model = args => args[args.indexOf("--model") + 1];
  assert.equal(model(f.run(["0", "run", "--agent", "tellico-worker-1", "hi"]).captured.args),
    "tellico-1-worker/qwen3.8-27b-gsq-iq3s#xhigh");
  assert.equal(model(f.run(["0", "--think", "low", "run", "--agent=tellico-worker-0", "hi"]).captured.args),
    "tellico-0-worker/qwen3.8-27b-gsq-iq3s#low");
  assert.equal(model(f.run(["run", "--agent", "tellico-worker-0", "hi"], { TELLICO_WORKER_THINK: "off" }).captured.args),
    "tellico-0-worker/qwen3.8-27b-gsq-iq3s#off");
  // Another agent keeps its own model; an explicit --model is the user's.
  assert.equal(f.run(["run", "--agent", "orchestrate-tellico-0", "hi"]).captured.args.indexOf("--model"), -1);
  const own = f.run(["run", "--agent", "tellico-worker-1", "--model", "x/y", "hi"]).captured.args;
  assert.equal(own.filter(a => a === "--model").length, 1);
  assert.equal(model(own), "x/y");
});


// --- isolation ---------------------------------------------------------------

// OpenCode 2 reads ~/.config/opencode and ~/.claude/skills into every session
// (3,729 tokens per request on one device, 2026-12-15). Every way the
// launcher starts OpenCode points it at this setup's own directory instead.
test("every launch reads this setup's own OpenCode config directory, not the user's", t => {
  const f = fixture(t);
  const home = join(f.installed, "opencode-home");
  for (const args of [["0"], ["0", "run", "hi"], ["serve", "--port", "4123"], ["1", "--orchestrate"]]) {
    const { captured, status } = f.run(args);
    assert.equal(status, 0, args.join(" "));
    assert.equal(captured.configDir, home, args.join(" "));
    assert.equal(captured.noClaudeSkills, "1", args.join(" "));
  }
  // t3code's and VS Code's servers are "serve" launches too.
  assert.equal(f.run(["serve"], { TELLICO_T3CODE: "1" }).captured.configDir, home);
  // An empty AGENTS.md (it shadows ~/.claude/CLAUDE.md) and a skills directory.
  assert.equal(readFileSync(join(home, "AGENTS.md"), "utf8"), "");
  assert.ok(lstatSync(join(home, "skills")).isDirectory());
});

test("the user's TUI settings are linked in, and nothing that reaches the model", t => {
  const f = fixture(t);
  const user = join(f.configHome, "opencode");
  mkdirSync(join(user, "themes"), { recursive: true });
  mkdirSync(join(user, "plugins"));
  mkdirSync(join(user, "skill"));
  for (const name of ["cli.json", "tui-preferences.jsonc", "opencode.json", "AGENTS.md"]) {
    writeFileSync(join(user, name), "{}\n");
  }
  const home = join(f.installed, "opencode-home");
  assert.equal(f.run(["0"]).status, 0);
  for (const name of ["cli.json", "tui-preferences.jsonc", "themes"]) {
    assert.equal(readlinkSync(join(home, name)), join(user, name), name);
  }
  for (const name of ["plugins", "skill", "opencode.json"]) {
    assert.ok(!existsSync(join(home, name)), name);
  }
  // The empty AGENTS.md is this setup's, never the user's.
  assert.ok(!lstatSync(join(home, "AGENTS.md")).isSymbolicLink());
  // A second launch keeps what is there, a file of its own included.
  rmSync(join(home, "themes"));
  writeFileSync(join(home, "themes"), "mine\n");
  writeFileSync(join(home, "AGENTS.md"), "kept\n");
  assert.equal(f.run(["0"]).status, 0);
  assert.equal(readFileSync(join(home, "themes"), "utf8"), "mine\n");
  assert.equal(readFileSync(join(home, "AGENTS.md"), "utf8"), "kept\n");
});

// OpenCode 2.5 saves a TUI setting by renaming cli.json.tmp over cli.json,
// which replaces the link with a regular file; the next launch restores it,
// so the user's own settings stay the ones a Tellico session reads.
test("a settings file OpenCode rewrote in place of its link is linked again", t => {
  const f = fixture(t);
  const user = join(f.configHome, "opencode");
  mkdirSync(user, { recursive: true });
  writeFileSync(join(user, "cli.json"), '{"theme":"user"}\n');
  writeFileSync(join(user, "tui-preferences.jsonc"), "{}\n");
  const home = join(f.installed, "opencode-home");
  assert.equal(f.run(["0"]).status, 0);
  for (const name of ["cli.json", "tui-preferences.jsonc"]) {
    rmSync(join(home, name));
    writeFileSync(join(home, name), '{"theme":"frozen"}\n');
  }
  assert.equal(f.run(["0"]).status, 0);
  for (const name of ["cli.json", "tui-preferences.jsonc"]) {
    assert.equal(readlinkSync(join(home, name)), join(user, name), name);
  }
  assert.equal(readFileSync(join(home, "cli.json"), "utf8"), '{"theme":"user"}\n');
  // With no file of the user's to link to, a file of Tellico's own is kept.
  rmSync(join(user, "tui-preferences.jsonc"));
  rmSync(join(home, "tui-preferences.jsonc"));
  writeFileSync(join(home, "tui-preferences.jsonc"), "{}\n");
  assert.equal(f.run(["0"]).status, 0);
  assert.ok(!lstatSync(join(home, "tui-preferences.jsonc")).isSymbolicLink());
});

// The tellico-vscode extension writes "All projects" MCP servers to
// ~/.config/opencode and says they reach every session, Tellico's included.
// The server it starts (OPENCODE_CALLER=vscode) carries exactly that key across.
test("a server VS Code starts keeps the user's global MCP servers, and nothing else of theirs", t => {
  const f = fixture(t);
  const user = join(f.configHome, "opencode");
  mkdirSync(user, { recursive: true });
  writeFileSync(join(user, "opencode.json"), JSON.stringify({
    mcp: { docs: { type: "remote", url: "https://example.invalid/mcp" } },
    agent: { mine: { prompt: "personal" } }, instructions: ["personal.md"],
  }));
  writeFileSync(join(user, "opencode.jsonc"), `{
  // JSONC, as the extension may find it
  "mcp": { "local": { "type": "local", "command": ["x"], }, },
}`);
  const vscode = f.run(["serve", "--port", "4123"], { OPENCODE_CALLER: "vscode" }).captured;
  assert.equal(vscode.configDir, join(f.installed, "opencode-home"));
  assert.deepEqual(vscode.config.mcp, {
    docs: { type: "remote", url: "https://example.invalid/mcp" },
    local: { type: "local", command: ["x"] },
  });
  assert.equal(vscode.config.agent.mine, undefined);
  assert.equal(vscode.config.instructions, undefined);
  // Everything else stays isolated: the TUI, a plain serve, and VS Code with
  // isolation off (which reads the user's directory itself).
  assert.equal(f.run(["0"]).captured.config.mcp, undefined);
  assert.equal(f.run(["serve"]).captured.config.mcp, undefined);
  assert.equal(f.run(["serve"], { OPENCODE_CALLER: "vscode", TELLICO_ISOLATE: "0" }).captured.config.mcp, undefined);
  // An unreadable file adds nothing and does not stop the launch.
  writeFileSync(join(user, "opencode.json"), "{ not json");
  rmSync(join(user, "opencode.jsonc"));
  const broken = f.run(["serve"], { OPENCODE_CALLER: "vscode" });
  assert.equal(broken.status, 0);
  assert.equal(broken.captured.config.mcp, undefined);
});

test("TELLICO_ISOLATE=0 leaves OpenCode on the user's own config", t => {
  const f = fixture(t);
  for (const value of ["0", "off"]) {
    const { captured } = f.run(["0"], { TELLICO_ISOLATE: value });
    assert.equal(captured.configDir, undefined);
    assert.equal(captured.noClaudeSkills, undefined);
  }
  assert.ok(!existsSync(join(f.installed, "opencode-home")));
  assert.equal(f.run(["0"], { TELLICO_ISOLATE: "maybe" }).status, 2);
  // The full prompt set names skills only an isolated session has.
  const full = f.run(["0", "--prompt-set", "full"], { TELLICO_ISOLATE: "0" });
  assert.equal(full.status, 0, full.stderr);
  assert.match(full.stderr, /--prompt-set full names this setup's tellico-\* skills/);
  assert.doesNotMatch(f.run(["0", "--prompt-set", "full"]).stderr, /tellico-\* skills/);
});

test("a directory that cannot be made is reported, and the session still starts", t => {
  const f = fixture(t);
  writeFileSync(join(f.installed, "opencode-home"), "not a directory\n");
  const launch = f.run(["0"]);
  assert.equal(launch.status, 0);
  assert.equal(launch.captured.configDir, undefined);
  assert.match(launch.stderr, /cannot set up .*opencode-home/);
});

// The real overlay helper, not the fixture's stub: under isolation cli.json is
// a symlink in another directory, so a relative plugin path would miss.
test("the CLI overlay keeps the user's plugins, with relative paths made absolute", t => {
  const dir = mkdtempSync(join(tmpdir(), "tellico-overlay-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, "opencode"));
  writeFileSync(join(dir, "opencode/cli.json"), `{
  // JSONC, as OpenCode writes it
  "keybinds": { "diff.open": "<leader>v" },
  "plugins": ["./plugins/token-tracker.tsx", "../shared/x.tsx", "npm-plugin@1.0.0", "/abs/y.tsx",],
}`);
  const overlay = () => spawnSync("sh", ["-c", '. "$1/lib/checks.sh"; tellico_cli_plugin_overlay /panel', "sh", root],
    { env: { ...process.env, XDG_CONFIG_HOME: dir }, encoding: "utf8" }).stdout;
  assert.deepEqual(JSON.parse(overlay()).plugins, [join(dir, "opencode/plugins/token-tracker.tsx"),
    join(dir, "shared/x.tsx"), "npm-plugin@1.0.0", "/abs/y.tsx", "/panel"]);
  rmSync(join(dir, "opencode/cli.json"));
  assert.deepEqual(JSON.parse(overlay()), { plugins: ["/panel"] });
  writeFileSync(join(dir, "opencode/cli.json"), "{ not json");
  assert.equal(overlay(), "");
});

// --- tools -------------------------------------------------------------------

test("Code Mode is hidden by its namespaces, never by denying execute alone", () => {
  // execute denied alone turns its 28 namespaced tools into direct ones
  // (+3.9k tokens, measured on 2.5.0); denying the namespaces too removes them.
  for (const [name, agent] of Object.entries(config.agent)) {
    if (!/tellico/.test(name)) continue;
    const rules = agent.permission;
    assert.equal(rules.execute, "deny", name);
    for (const pattern of ["automation_*", "classify", "generate_*", "opencode_*"]) {
      assert.equal(rules[pattern], "deny", `${name} ${pattern}`);
    }
  }
  for (const n of ["0", "1"]) {
    for (const lead of ["build-tellico-" + n, "orchestrate-tellico-" + n]) {
      // Leads keep reading and writing outside the project, as before.
      assert.equal(config.agent[lead].permission.external_directory, "allow", lead);
      assert.equal(config.agent[lead].permission.question, undefined, lead);
    }
    // Nobody can answer a background worker's question.
    const worker = config.agent["tellico-worker-" + n].permission;
    assert.equal(worker.question, "deny");
    // Rules are matched last first, so the denies must follow the worker's "*".
    assert.equal(Object.keys(worker)[0], "*");
  }
});

test("a one-shot run denies the question tool to every primary; the TUI and serve keep it", t => {
  const f = fixture(t);
  const run = f.run(["0", "--think", "low", "--steps", "50", "run", "hi"]).captured.config.agent;
  for (const name of ["build-tellico-0", "build-tellico-1", "orchestrate-tellico-0", "orchestrate-tellico-1"]) {
    // Merged with the other per-launch settings in one object per agent.
    assert.deepEqual(run[name].permission, { question: "deny" }, name);
    assert.equal(run[name].variant, "low");
    assert.equal(run[name].steps, 50);
  }
  assert.deepEqual(f.run(["run", "hi"]).captured.config.agent["build-tellico-1"], { permission: { question: "deny" } });
  for (const args of [["0"], ["serve"]]) {
    assert.equal(f.run(args).captured.config.agent["build-tellico-0"], undefined, args[0]);
  }
});

// --- shell environment -------------------------------------------------------

test("agents' shells get non-interactive defaults, and the user's own values win", t => {
  const f = fixture(t);
  const expected = { PAGER: "cat", GIT_PAGER: "cat", GIT_EDITOR: "true", EDITOR: "true",
    PIP_PROGRESS_BAR: "off", TQDM_DISABLE: "1", NO_COLOR: "1", npm_config_yes: "true",
    DEBIAN_FRONTEND: "noninteractive" };
  for (const args of [["0"], ["0", "run", "hi"], ["serve"]]) {
    // CI stays unset: tools change behaviour, not just output, under CI=1.
    assert.deepEqual(f.run(args).captured.env, expected, args.join(" "));
  }
  const own = f.run(["0"], { PAGER: "less -R", EDITOR: "vim", NO_COLOR: "", CI: "1" }).captured.env;
  assert.equal(own.PAGER, "less -R");
  assert.equal(own.EDITOR, "vim");
  // Set but empty is still the user's choice.
  assert.equal(own.NO_COLOR, "");
  assert.equal(own.CI, "1");
  assert.equal(own.GIT_PAGER, "cat");
});
