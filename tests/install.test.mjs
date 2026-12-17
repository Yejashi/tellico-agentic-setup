import assert from "node:assert/strict";
import { test } from "node:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";

const root = fileURLToPath(new URL("../", import.meta.url));
const config = JSON.parse(readFileSync(join(root, "config/opencode.json"), "utf8"));

// OpenCode silently skips a plugin the config names but cannot find, so a
// plugin added to config/opencode.json and not to install.sh would simply
// never run. A fresh install must contain every one of them.
test("a fresh install contains every plugin the config names", t => {
  const home = mkdtempSync(join(tmpdir(), "tellico-install-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const key = join(home, "key");
  writeFileSync(key, "sk-tellico-test\n", { mode: 0o600 });
  // What an install from before OpenCode 1 was dropped left behind.
  const installed = join(home, ".config/tellico-qwen");
  const legacy = ["tui.json", "plugins/tui/subagent-watch.js",
    "plugins/compaction-guard/index.js", "plugins/compaction-guard/package.json",
    // The per-agent prompts that core.md and prompts/roles/ replaced.
    "prompts/build.md", "prompts/orchestrate.md", "prompts/worker.md",
    // A Tellico skill this checkout no longer ships.
    "opencode-home/skills/tellico-retired/SKILL.md"];
  for (const file of legacy) {
    mkdirSync(join(installed, file, ".."), { recursive: true });
    writeFileSync(join(installed, file), "old\n");
  }
  const result = spawnSync("sh", [join(root, "install.sh"), "--gateway", "--api-key-file", key, "--no-start"], {
    env: { ...process.env, HOME: home, XDG_CONFIG_HOME: join(home, ".config"),
      XDG_STATE_HOME: join(home, ".local/state"), XDG_CACHE_HOME: join(home, ".cache") },
    input: "",
    encoding: "utf8",
    timeout: 60000,
  });
  assert.equal(result.status, 0, result.stderr);
  const pluginDir = join(home, ".config/tellico-qwen/plugins");
  const named = config.plugin.map(entry => entry.replace("__TELLICO_PLUGIN_DIR__/", ""));
  assert.deepEqual(named.sort(), ["disk-guard", "dispatch-balance", "loop-guard", "remote-control", "secret-guard",
    "tellico-edit-check", "tellico-git-guard", "tellico-markup-scrub", "tellico-orientation", "tellico-roles"]);
  for (const name of named) {
    for (const file of ["index.js", "package.json"]) {
      assert.ok(existsSync(join(pluginDir, name, file)), `${name}/${file} not installed`);
    }
  }
  for (const file of legacy) assert.ok(!existsSync(join(installed, file)), `${file} left behind`);
  assert.ok(!existsSync(join(pluginDir, "tui")));
  assert.ok(!existsSync(join(pluginDir, "compaction-guard")));
  // The isolated OpenCode config directory opencode-tellico points at: an
  // empty AGENTS.md and a skills directory, nothing of the user's.
  assert.equal(readFileSync(join(installed, "opencode-home/AGENTS.md"), "utf8"), "");
  assert.ok(existsSync(join(installed, "opencode-home/skills")));
  assert.ok(!existsSync(join(installed, "opencode-home/skills/tellico-retired")));
  // Every skill this checkout ships, where OpenCode 2.5.0 discovers skills
  // under OPENCODE_CONFIG_DIR, and the prompts and role tails the agents use.
  const skills = readdirSync(join(root, "skills"));
  assert.ok(skills.length > 0);
  for (const name of skills) {
    assert.equal(readFileSync(join(installed, "opencode-home/skills", name, "SKILL.md"), "utf8"),
      readFileSync(join(root, "skills", name, "SKILL.md"), "utf8"), name);
    // and in pi's agent directory, where pi 1.1 discovers <agent-dir>/skills/
    assert.equal(readFileSync(join(installed, "pi/skills", name, "SKILL.md"), "utf8"),
      readFileSync(join(root, "skills", name, "SKILL.md"), "utf8"), "pi " + name);
  }
  for (const file of ["core.md", "core-extended.md", "roles/build.md", "roles/orchestrate.md", "roles/worker.md"]) {
    assert.ok(existsSync(join(installed, "prompts", file)), file);
  }
  // tellico_check_config finds every plugin and prompt in place.
  const check = spawnSync("sh", ["-c", '. "$1/lib/checks.sh"; tellico_check_config "$2"', "sh", root,
    join(installed, "opencode.json")], { encoding: "utf8" });
  assert.equal(check.status, 0, check.stderr);
  // And doctor's drift check finds every installed copy, none missing or stale.
  const drift = spawnSync("sh", ["-c",
    '. "$1/lib/checks.sh"; tellico_check_drift "$1" "$2" "$3"; echo "rc=$? stale=$tellico_drifted absent=$tellico_drift_absent"',
    "sh", root, installed, join(home, ".local/bin")], { encoding: "utf8" });
  assert.equal(drift.stdout.trim(), "rc=0 stale= absent=");

  // The same checks fail when something is changed after installing: an
  // edited skill, a tellico-* skill the checkout no longer ships, and a role
  // tail that is gone.
  const driftNow = () => spawnSync("sh", ["-c",
    '. "$1/lib/checks.sh"; tellico_check_drift "$1" "$2" "$3"; echo "rc=$? stale=$tellico_drifted absent=$tellico_drift_absent"',
    "sh", root, installed, join(home, ".local/bin")], { encoding: "utf8" }).stdout.trim();
  const skill = join(installed, "opencode-home/skills", skills[0], "SKILL.md");
  writeFileSync(skill, readFileSync(skill, "utf8") + "\nedited\n");
  mkdirSync(join(installed, "opencode-home/skills/tellico-retired"), { recursive: true });
  writeFileSync(join(installed, "opencode-home/skills/tellico-retired/SKILL.md"), "---\nname: tellico-retired\n---\n");
  rmSync(join(installed, "prompts/roles/worker.md"));
  const after = driftNow();
  assert.match(after, /^rc=1 /);
  assert.match(after, new RegExp("stale=.* opencode-home/skills/" + skills[0] + "( |$)"));
  assert.match(after, /stale=.* skills\/tellico-retired \(no longer shipped\)/);
  assert.match(after, /absent=.*prompts\/roles\/worker\.md/);
  const broken = spawnSync("sh", ["-c", '. "$1/lib/checks.sh"; tellico_check_config "$2"', "sh", root,
    join(installed, "opencode.json")], { encoding: "utf8" });
  assert.equal(broken.status, 1);
  assert.match(broken.stderr, /prompt not installed: .*prompts\/roles\/worker\.md/);
});

// TELLICO_BIN_DIR stages an install beside a live one: the commands go there
// and nowhere near ~/.local/bin, and doctor and uninstall look there too.
test("TELLICO_BIN_DIR installs the commands elsewhere, and doctor and uninstall follow it", t => {
  const home = mkdtempSync(join(tmpdir(), "tellico-bindir-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const key = join(home, "key");
  writeFileSync(key, "sk-tellico-test\n", { mode: 0o600 });
  const stubs = join(home, "stubs");
  mkdirSync(stubs);
  writeFileSync(join(stubs, "systemctl"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  const staged = join(home, "stage/bin");
  const env = { ...process.env, HOME: home, XDG_CONFIG_HOME: join(home, "stage/config"),
    XDG_STATE_HOME: join(home, "stage/state"), XDG_CACHE_HOME: join(home, "stage/cache"),
    T3CODE_HOME: join(home, "stage/t3"), TELLICO_BIN_DIR: staged, PATH: stubs + ":" + process.env.PATH };
  const result = spawnSync("sh", [join(root, "install.sh"), "--gateway", "--api-key-file", key, "--no-start"],
    { env, input: "", encoding: "utf8", timeout: 60000 });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /TELLICO_BIN_DIR\) is not on PATH/);
  for (const name of ["opencode-tellico", "tellico-qwen-tunnel", "pi-tellico", "tellico-look"]) {
    assert.ok(existsSync(join(staged, name)), name);
  }
  assert.ok(!existsSync(join(home, ".local/bin")));
  assert.ok(!existsSync(join(home, ".config")));
  const doctor = spawnSync("sh", [join(root, "doctor.sh"), "--gateway-url", "http://127.0.0.1:9/v1"], { env: { ...env, PATH: staged + ":" + env.PATH },
    encoding: "utf8", timeout: 60000 });
  assert.match(doctor.stdout, new RegExp("path +OK +" + staged + " on PATH"));
  assert.match(doctor.stdout, /installed +OK +copies match this checkout/);
  const removed = spawnSync("sh", [join(root, "uninstall.sh")], { env, input: "", encoding: "utf8", timeout: 60000 });
  assert.equal(removed.status, 0, removed.stderr);
  assert.ok(!existsSync(join(staged, "opencode-tellico")));
});

// install.sh adds a "tellico" OpenCode instance to t3code's settings. Every
// run here points HOME and T3CODE_HOME into a temporary directory, and a stub
// systemctl keeps uninstall.sh away from the real user's services.
function t3codeHome(t, settings) {
  const home = mkdtempSync(join(tmpdir(), "tellico-t3code-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const t3 = join(home, ".t3");
  if (settings !== undefined) {
    mkdirSync(join(t3, "userdata"), { recursive: true });
    if (settings !== null) writeFileSync(join(t3, "userdata/settings.json"), JSON.stringify(settings));
  }
  const stubs = join(home, "stubs");
  mkdirSync(stubs);
  writeFileSync(join(stubs, "systemctl"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  const key = join(home, "key");
  writeFileSync(key, "sk-tellico-test\n", { mode: 0o600 });
  const env = { ...process.env, HOME: home, XDG_CONFIG_HOME: join(home, ".config"), T3CODE_HOME: t3,
    XDG_STATE_HOME: join(home, ".local/state"), XDG_CACHE_HOME: join(home, ".cache"),
    PATH: stubs + ":" + process.env.PATH };
  const settingsPath = join(t3, "userdata/settings.json");
  return {
    home,
    settingsPath,
    binary: join(home, ".local/bin/opencode-tellico"),
    settings: () => JSON.parse(readFileSync(settingsPath, "utf8")),
    install(args = []) {
      const result = spawnSync("sh", [join(root, "install.sh"), "--gateway", "--api-key-file", key, "--no-start", ...args],
        { env, input: "", encoding: "utf8", timeout: 60000 });
      assert.equal(result.status, 0, result.stderr);
      return result;
    },
    uninstall() {
      const result = spawnSync("sh", [join(root, "uninstall.sh")], { env, input: "", encoding: "utf8", timeout: 60000 });
      assert.equal(result.status, 0, result.stderr);
      return result;
    },
  };
}

test("install adds a Tellico t3code instance and keeps the user's settings and OpenCode instance", t => {
  const f = t3codeHome(t, { idleCompaction: "onReturn", providerInstances: { opencode: { driver: "opencode", enabled: true } } });
  f.install();
  const settings = f.settings();
  assert.equal(settings.idleCompaction, "onReturn");
  assert.deepEqual(settings.providerInstances.opencode, { driver: "opencode", enabled: true });
  assert.deepEqual(settings.providerInstances.tellico, {
    driver: "opencode", displayName: "Tellico", enabled: true,
    environment: [{ name: "TELLICO_T3CODE", value: "1", sensitive: false }],
    config: { binaryPath: f.binary },
  });
  // The "Tellico Frontier" instance older installs added is retired.
  assert.equal(settings.providerInstances["tellico-frontier"], undefined);
  assert.match(readFileSync(join(f.home, ".config/tellico-qwen/client.env"), "utf8"), /^TELLICO_T3CODE_INSTANCE='1'$/m);
});

test("a rerun keeps the user's changes to the instance and does not repeat the variable", t => {
  const f = t3codeHome(t, {});
  f.install();
  const settings = f.settings();
  Object.assign(settings.providerInstances.tellico, { displayName: "Cluster", enabled: false });
  settings.providerInstances.tellico.environment.push({ name: "TELLICO_THINK", value: "low", sensitive: false });
  writeFileSync(f.settingsPath, JSON.stringify(settings));
  f.install();
  const tellico = f.settings().providerInstances.tellico;
  assert.equal(tellico.displayName, "Cluster");
  assert.equal(tellico.enabled, false);
  assert.deepEqual(tellico.environment.map(variable => variable.name).sort(), ["TELLICO_T3CODE", "TELLICO_THINK"]);
});

// The frontier lead was removed on 2026-12-15. A reinstall takes its t3code
// instance and the picker preferences t3code keeps under that name with it,
// but only while the instance still runs this setup's launcher.
function legacyFrontier(binaryPath) {
  return {
    providerInstances: {
      opencode: { driver: "opencode", enabled: true },
      "tellico-frontier": {
        driver: "opencode", displayName: "Tellico Frontier", enabled: true,
        environment: [{ name: "TELLICO_T3CODE", value: "frontier", sensitive: false }],
        config: { binaryPath },
      },
    },
    providerModelPreferences: {
      tellico: { hiddenModels: ["a"] },
      "tellico-frontier": { hiddenModels: ["b"], modelOrder: ["c"] },
    },
  };
}

test("a reinstall removes the retired Tellico Frontier instance and its picker preferences", t => {
  const f = t3codeHome(t, {});
  writeFileSync(f.settingsPath, JSON.stringify(legacyFrontier(f.binary)));
  f.install();
  const settings = f.settings();
  assert.equal(settings.providerInstances["tellico-frontier"], undefined);
  assert.equal(settings.providerModelPreferences["tellico-frontier"], undefined);
  assert.deepEqual(settings.providerModelPreferences.tellico, { hiddenModels: ["a"] });
  assert.equal(settings.providerInstances.tellico.config.binaryPath, f.binary);
  assert.deepEqual(settings.providerInstances.opencode, { driver: "opencode", enabled: true });
  // One the user repointed at another binary is theirs.
  const repointed = t3codeHome(t, legacyFrontier("/opt/other/opencode"));
  repointed.install();
  assert.equal(repointed.settings().providerInstances["tellico-frontier"].config.binaryPath, "/opt/other/opencode");
  assert.deepEqual(repointed.settings().providerModelPreferences["tellico-frontier"], { hiddenModels: ["b"], modelOrder: ["c"] });
});

// What the frontier lead, tellico-savings and the frontier staff installed.
const FRONTIER_LEGACY = [
  ".config/tellico-qwen/prompts/frontier.md",
  ".config/tellico-qwen/savings/tellico_savings.py",
  ".config/tellico-qwen/plugins/frontier-guard/index.js",
  ".config/tellico-qwen/plugins/frontier-guard/package.json",
  ".local/bin/tellico-savings",
  ".local/state/tellico-qwen/savings-ledger.json",
  ".local/state/tellico-qwen/savings-pushed.json",
  ".cache/tellico-qwen/models-dev.json",
  ".local/bin/tellico-staff",
  ".config/tellico-qwen/frontier/run_staff.py",
  ".config/tellico-qwen/frontier/staff/server.py",
  ".config/tellico-qwen/frontier/staff/__pycache__/server.cpython-314.pyc",
  ".config/tellico-qwen/plugins/frontier-staff/index.js",
  ".config/tellico-qwen/plugins/tui-v2/staff/tui.js",
  ".local/state/tellico-qwen/staff/events.jsonl",
  ".local/state/tellico-qwen/staff/live.json",
];
const FRONTIER_LEGACY_DIRS = [
  ".config/tellico-qwen/savings", ".config/tellico-qwen/plugins/frontier-guard",
  ".config/tellico-qwen/frontier", ".config/tellico-qwen/plugins/frontier-staff",
  ".config/tellico-qwen/plugins/tui-v2/staff", ".local/state/tellico-qwen/staff",
];

function seedFrontierLegacy(home) {
  for (const path of [...FRONTIER_LEGACY, ".config/tellico-qwen/staff/libraries/notes.md"]) {
    mkdirSync(join(home, path, ".."), { recursive: true });
    writeFileSync(join(home, path), "old\n");
  }
}

test("a reinstall removes the frontier lead's, tellico-savings' and the staff's files", t => {
  const f = t3codeHome(t);
  seedFrontierLegacy(f.home);
  f.install();
  for (const path of [...FRONTIER_LEGACY, ...FRONTIER_LEGACY_DIRS]) assert.equal(existsSync(join(f.home, path)), false, path);
  // The staff's libraries are the user's.
  assert.equal(readFileSync(join(f.home, ".config/tellico-qwen/staff/libraries/notes.md"), "utf8"), "old\n");
  // The TUI panel that is still shipped stays.
  assert.ok(existsSync(join(f.home, ".config/tellico-qwen/plugins/tui-v2/subagents/tui.js")));
});

test("uninstall removes the frontier lead's leftovers too, without a reinstall first", t => {
  const f = t3codeHome(t);
  f.install();
  seedFrontierLegacy(f.home);
  const { stdout } = f.uninstall();
  for (const path of [...FRONTIER_LEGACY, ...FRONTIER_LEGACY_DIRS]) assert.equal(existsSync(join(f.home, path)), false, path);
  assert.equal(existsSync(join(f.home, ".config/tellico-qwen/plugins")), false);
  assert.equal(existsSync(join(f.home, ".local/state/tellico-qwen")), false);
  assert.equal(existsSync(join(f.home, ".cache/tellico-qwen")), false);
  assert.equal(readFileSync(join(f.home, ".config/tellico-qwen/staff/libraries/notes.md"), "utf8"), "old\n");
  assert.match(stdout, /Kept .*tellico-qwen\/staff/);
});

test("--no-t3code removes the instance and is remembered; --t3code restores it", t => {
  const f = t3codeHome(t, {});
  f.install();
  writeFileSync(f.settingsPath, JSON.stringify({ ...f.settings(), ...legacyFrontier(f.binary),
    providerInstances: { ...f.settings().providerInstances, ...legacyFrontier(f.binary).providerInstances } }));
  f.install(["--no-t3code"]);
  assert.equal(f.settings().providerInstances.tellico, undefined);
  assert.equal(f.settings().providerInstances["tellico-frontier"], undefined);
  assert.equal(f.settings().providerModelPreferences["tellico-frontier"], undefined);
  // The Tellico instance's picker preferences are the user's, and outlive it.
  assert.deepEqual(f.settings().providerModelPreferences.tellico, { hiddenModels: ["a"] });
  f.install();
  assert.equal(f.settings().providerInstances.tellico, undefined);
  f.install(["--t3code"]);
  assert.equal(f.settings().providerInstances.tellico.config.binaryPath, f.binary);
  assert.deepEqual(f.settings().providerModelPreferences.tellico, { hiddenModels: ["a"] });
  // uninstall.sh takes the instance and leaves its preferences too.
  f.uninstall();
  assert.equal(f.settings().providerInstances.tellico, undefined);
  assert.deepEqual(f.settings().providerModelPreferences.tellico, { hiddenModels: ["a"] });
});

test("t3code is left alone until it has been opened, and settings.json is created when missing", t => {
  const unopened = t3codeHome(t);
  unopened.install();
  assert.equal(existsSync(join(unopened.home, ".t3")), false);
  const fresh = t3codeHome(t, null);
  fresh.install();
  assert.equal(fresh.settings().providerInstances.tellico.driver, "opencode");
});

test("a tellico instance of another driver is not overwritten", t => {
  const f = t3codeHome(t, { providerInstances: { tellico: { driver: "codex" } } });
  const { stderr } = f.install();
  assert.match(stderr, /Skipped t3code/);
  assert.deepEqual(f.settings().providerInstances.tellico, { driver: "codex" });
});

test("uninstall removes the isolated OpenCode directory and only its links to the user's files", t => {
  const f = t3codeHome(t, {});
  f.install();
  const user = join(f.home, ".config/opencode");
  mkdirSync(user, { recursive: true });
  writeFileSync(join(user, "cli.json"), "{}\n");
  const home = join(f.home, ".config/tellico-qwen/opencode-home");
  symlinkSync(join(user, "cli.json"), join(home, "cli.json"));  // as opencode-tellico links it
  assert.ok(existsSync(join(home, "skills/tellico-review/SKILL.md")));
  f.uninstall();
  assert.ok(!existsSync(home));
  assert.equal(readFileSync(join(user, "cli.json"), "utf8"), "{}\n");
});

test("uninstall removes this setup's skills and leaves a skill someone else put there", t => {
  const f = t3codeHome(t, {});
  f.install();
  const skills = join(f.home, ".config/tellico-qwen/opencode-home/skills");
  mkdirSync(join(skills, "mine"));
  writeFileSync(join(skills, "mine/SKILL.md"), "---\nname: mine\n---\n");
  f.uninstall();
  assert.deepEqual(readdirSync(skills), ["mine"]);
});

test("uninstall removes only an instance that still runs this setup's launcher", t => {
  const ours = t3codeHome(t, { providerInstances: { opencode: { driver: "opencode" } } });
  ours.install();
  ours.uninstall();
  assert.deepEqual(ours.settings().providerInstances, { opencode: { driver: "opencode" } });
  const repointed = t3codeHome(t, {});
  repointed.install();
  const settings = repointed.settings();
  settings.providerInstances.tellico.config.binaryPath = "/opt/other/opencode";
  writeFileSync(repointed.settingsPath, JSON.stringify(settings));
  repointed.uninstall();
  assert.equal(repointed.settings().providerInstances.tellico.config.binaryPath, "/opt/other/opencode");
});
