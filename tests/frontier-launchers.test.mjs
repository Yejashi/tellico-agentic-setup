import assert from "node:assert/strict";
import { test } from "node:test";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";

const root = fileURLToPath(new URL("../", import.meta.url));

// claude-tellico and codex-tellico: Claude Code or Codex as the frontier lead,
// both loading mcp/tellico_workers_mcp.py per launch.
function fixture(t, launcher = "claude-tellico", tool = "claude") {
  const dir = mkdtempSync(join(tmpdir(), "tellico-lead-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const bin = join(dir, "bin");
  const installed = join(dir, "config", "tellico-qwen");
  mkdirSync(bin);
  mkdirSync(join(installed, "mcp"), { recursive: true });
  mkdirSync(join(installed, "prompts"));
  copyFileSync(join(root, "bin", launcher), join(bin, launcher));
  copyFileSync(join(root, "mcp/tellico_workers_mcp.py"), join(installed, "mcp/tellico_workers_mcp.py"));
  copyFileSync(join(root, "prompts/frontier-mcp.md"), join(installed, "prompts/frontier-mcp.md"));
  writeFileSync(join(bin, "tellico-qwen-tunnel"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  writeFileSync(join(bin, "opencode-tellico"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  const capture = join(dir, "capture.mjs");
  writeFileSync(capture, "process.stdout.write(JSON.stringify({ args: process.argv.slice(2), think: process.env.TELLICO_THINK }));");
  writeFileSync(join(bin, tool), `#!/bin/sh\nexec "${process.execPath}" "${capture}" "$@"\n`, { mode: 0o755 });
  return {
    bin, installed,
    run(args = [], env = {}) {
      const result = spawnSync("sh", [join(bin, launcher), ...args], {
        env: { PATH: `${bin}:${process.env.PATH}`, HOME: dir, XDG_CONFIG_HOME: join(dir, "config"), ...env },
        encoding: "utf8", timeout: 5000,
      });
      return { ...result, captured: result.status === 0 ? JSON.parse(result.stdout) : null };
    },
  };
}

function option(args, name) {
  const i = args.indexOf(name);
  return i < 0 ? undefined : args[i + 1];
}

test("claude-tellico loads the bridge, denies edits and pre-approves dispatch", t => {
  const f = fixture(t);
  const { captured, status } = f.run(["fix the build"]);
  assert.equal(status, 0);
  const { args } = captured;
  const mcp = JSON.parse(option(args, "--mcp-config"));
  const server = mcp.mcpServers["tellico-workers"];
  assert.equal(server.command, "python3");
  assert.deepEqual(server.args, ["-I", join(f.installed, "mcp/tellico_workers_mcp.py")]);
  assert.equal(server.env.TELLICO_OPENCODE_TELLICO, join(f.bin, "opencode-tellico"));
  assert.equal(option(args, "--disallowedTools"), "Edit,Write,NotebookEdit");
  assert.equal(option(args, "--allowedTools"), "mcp__tellico-workers__tellico_run");
  assert.match(option(args, "--append-system-prompt"), /cannot change the project yourself/);
  assert.equal(option(args, "--model"), "sonnet");
  assert.equal(option(args, "--effort"), "high");
  // The user's own arguments come last, after every multi-valued option has ended.
  assert.equal(args.at(-1), "fix the build");
});

test("--model, --allow-edits and --think pass through as the user meant", t => {
  const f = fixture(t);
  const own = f.run(["--model", "opus", "--effort", "max"]).captured.args;
  assert.equal(own.filter(a => a === "--model").length, 1);
  assert.equal(option(own, "--model"), "opus");
  assert.equal(own.filter(a => a === "--effort").length, 1);
  assert.equal(option(own, "--effort"), "max");
  const edits = f.run(["--allow-edits", "--think", "low"]).captured;
  assert.equal(option(edits.args, "--disallowedTools"), "NotebookEdit");
  assert.match(option(edits.args, "--append-system-prompt"), /editing tools are available/);
  assert.equal(edits.think, "low");
  assert.equal(f.run(["--think", "high"]).status, 2);
});

test("claude-tellico refuses to start without the installed bridge", t => {
  const f = fixture(t);
  rmSync(join(f.installed, "mcp/tellico_workers_mcp.py"));
  const result = f.run();
  assert.equal(result.status, 1);
  assert.match(result.stderr, /install\.sh/);
});

// Codex takes everything as -c key=value overrides, parsed as TOML.
function codexConfig(args) {
  const out = {};
  args.forEach((a, i) => {
    if (args[i - 1] !== "-c") return;
    const eq = a.indexOf("=");
    out[a.slice(0, eq)] = a.slice(eq + 1);
  });
  return out;
}

test("codex-tellico runs the lead read-only with the bridge loaded and pre-approved", t => {
  const f = fixture(t, "codex-tellico", "codex");
  const { captured, status } = f.run(["exec", "fix the build"]);
  assert.equal(status, 0);
  const { args } = captured;
  const c = codexConfig(args);
  const mcp = "mcp_servers.tellico-workers";
  assert.equal(c[`${mcp}.command`], '"python3"');
  assert.deepEqual(JSON.parse(c[`${mcp}.args`]), ["-I", join(f.installed, "mcp/tellico_workers_mcp.py")]);
  assert.equal(c[`${mcp}.env`], `{TELLICO_OPENCODE_TELLICO="${join(f.bin, "opencode-tellico")}"}`);
  // Codex's own default is 60 s; a worker task takes minutes.
  assert.equal(Number(c[`${mcp}.tool_timeout_sec`]), 2700 + 120);
  assert.equal(c[`${mcp}.default_tools_approval_mode`], '"approve"');
  assert.match(c.developer_instructions, /cannot change the project yourself/);
  assert.equal(option(args, "--sandbox"), "read-only");
  // Terra at high effort unless the user says otherwise.
  assert.equal(option(args, "--model"), "gpt-6.1-terra");
  assert.equal(c.model_reasoning_effort, '"high"');
  assert.deepEqual(args.slice(-2), ["exec", "fix the build"]);
});

test("codex-tellico takes TELLICO_CODEX_MODEL unless -m is given, and --allow-edits", t => {
  const f = fixture(t, "codex-tellico", "codex");
  assert.equal(option(f.run([], { TELLICO_CODEX_MODEL: "gpt-6.1-sol" }).captured.args, "--model"), "gpt-6.1-sol");
  const own = f.run(["-m", "gpt-6.1-terra", "-c", "model_reasoning_effort=\"xhigh\""], { TELLICO_CODEX_MODEL: "gpt-6.1-sol" }).captured.args;
  assert.equal(own.indexOf("--model"), -1);
  assert.deepEqual(own.filter(a => a.includes("model_reasoning_effort")), ['model_reasoning_effort="xhigh"']);
  assert.equal(codexConfig(f.run([], { TELLICO_CODEX_EFFORT: "max" }).captured.args).model_reasoning_effort, '"max"');
  assert.equal(f.run([], { TELLICO_CODEX_EFFORT: 'x"y' }).status, 2);
  const edits = f.run(["--allow-edits"]).captured.args;
  assert.equal(option(edits, "--sandbox"), "workspace-write");
  assert.match(codexConfig(edits).developer_instructions, /you may edit files/);
  assert.equal(Number(codexConfig(f.run([], { TELLICO_WORKER_TIMEOUT: "60" }).captured.args)["mcp_servers.tellico-workers.tool_timeout_sec"]), 180);
});
