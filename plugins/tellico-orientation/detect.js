// What tellico-orientation detects about a working directory, as one compact
// text block, or "" when there is nothing worth saying. Every probe is
// bounded (git gets 2 s, files are read whole only when small, the directory
// walk stops early) and none of them throws.

import { execFile } from "node:child_process";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";

const GIT_TIMEOUT_MS = 2000;
const MAX_FILE_BYTES = 256 * 1024;
const MAX_VALUE_CHARS = 1100; // about 250 tokens
const WALK_MAX_DIRS = 2000;
const WALK_MAX_DEPTH = 4;
const SKIP_DIRS = new Set(["node_modules", "vendor", "dist", "build", "target", "venv", "__pycache__", "third_party", "out"]);

function readSmall(path) {
  try {
    const stats = statSync(path);
    if (!stats.isFile() || stats.size > MAX_FILE_BYTES) return "";
    return readFileSync(path, "utf8");
  } catch {
    return "";
  }
}

function exists(dir, ...names) {
  return names.find(name => {
    try { return existsSync(join(dir, name)); } catch { return false; }
  });
}

function git(dir) {
  return new Promise(resolvePromise => {
    try {
      execFile("git", ["status", "--porcelain=v1", "--branch"], {
        cwd: dir,
        timeout: GIT_TIMEOUT_MS,
        maxBuffer: 8 * 1024 * 1024,
        // Never take the index lock: an agent's own git command may be running.
        env: { ...process.env, GIT_OPTIONAL_LOCKS: "0", LC_ALL: "C" },
      }, (error, stdout) => {
        if (error) return resolvePromise("");
        resolvePromise(describeGit(String(stdout)));
      });
    } catch {
      resolvePromise("");
    }
  });
}

// "## main...origin/main [ahead 1]" plus one line per changed path.
export function describeGit(porcelain) {
  const lines = porcelain.split("\n").filter(Boolean);
  if (!lines.length || !lines[0].startsWith("## ")) return "";
  const head = lines[0].slice(3);
  let branch;
  let noCommits = head.match(/^No commits yet on (.+)$/) || head.match(/^Initial commit on (.+)$/);
  if (noCommits) branch = noCommits[1] + " (no commits yet)";
  else if (head.startsWith("HEAD (no branch)")) branch = "detached HEAD";
  else {
    const match = head.match(/^(.+?)(?:\.\.\.(\S+))?(?: \[(.+)\])?$/);
    branch = match ? match[1] : head;
    if (match && match[2] && match[3]) branch += " (" + match[2] + ": " + match[3] + ")";
  }
  const changed = lines.length - 1;
  // A count only, taken at session start: the agent still runs git status
  // --short before its first edit to learn which files hold the user's work.
  const state = changed === 0 ? "clean tree" : changed + " uncommitted file" + (changed === 1 ? "" : "s") + " (run git status --short for which)";
  return "git: branch " + branch + ", " + state;
}

// The repository's designated progress file: one AGENTS.md names, or
// .agent/PLANS.md when it exists. The core prompt has the agent keep its plan
// in this file and replace stale content, so naming the wrong one could have
// it overwrite a spec: a path counts only on a line that calls it a progress
// file in so many words, or when the file's own name says progress, plan,
// status or handoff. "Build what IMPLEMENTATION.md describes; do not stop
// after planning" names a spec, not a progress file.
const PROGRESS_PHRASE_RE = /\b(progress (file|log|notes?)|resume index|plan file|status file|handoff|hand-off|record (your )?progress|track (your )?progress|progress (is )?(kept|tracked|recorded))\b/i;
const PROGRESS_NAME_RE = /progress|plans?\b|status|handoff/i;

export function progressFile(dir) {
  const agents = readSmall(join(dir, "AGENTS.md"));
  if (agents) {
    for (const line of agents.split("\n")) {
      const phrase = PROGRESS_PHRASE_RE.test(line);
      if (!phrase && !/progress|plan|status|handoff/i.test(line)) continue;
      for (const match of line.matchAll(/[\x60"']?((?:\.?[\w-]+\/)*[\w.-]+\.(?:md|txt))[\x60"']?/g)) {
        const name = match[1];
        const file = name.split("/").pop();
        if (/^(AGENTS|README|CLAUDE|CHANGELOG|CONTRIBUTING)\.md$/i.test(file)) continue;
        if (!phrase && !PROGRESS_NAME_RE.test(file.replace(/\.(md|txt)$/i, ""))) continue;
        if (exists(dir, name)) return name + " (named in AGENTS.md)";
      }
    }
  }
  return exists(dir, ".agent/PLANS.md") || "";
}

function nestedAgents(dir) {
  const found = [];
  let visited = 0;
  const walk = (path, rel, depth) => {
    if (depth > WALK_MAX_DEPTH || visited >= WALK_MAX_DIRS) return;
    visited++;
    let entries;
    try { entries = readdirSync(path, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      if (entry.isDirectory()) {
        if (entry.name.startsWith(".") || SKIP_DIRS.has(entry.name)) continue;
        walk(join(path, entry.name), rel ? rel + "/" + entry.name : entry.name, depth + 1);
      } else if (rel && entry.name === "AGENTS.md") found.push(rel + "/AGENTS.md");
    }
  };
  walk(dir, "", 0);
  if (!found.length) return "";
  found.sort();
  const shown = found.slice(0, 3).join(", ") + (found.length > 3 ? ", ..." : "");
  return "nested AGENTS.md: " + found.length + " (" + shown + "); each arrives as a message when you first read a file under it";
}

function packageCommands(dir, add) {
  const text = readSmall(join(dir, "package.json"));
  if (!text) return;
  let manifest;
  try { manifest = JSON.parse(text); } catch { return; }
  const scripts = manifest && typeof manifest.scripts === "object" && manifest.scripts ? manifest.scripts : {};
  let runner = "npm";
  const declared = typeof manifest.packageManager === "string" ? manifest.packageManager.split("@")[0] : "";
  if (["npm", "pnpm", "yarn", "bun"].includes(declared)) runner = declared;
  else if (exists(dir, "pnpm-lock.yaml")) runner = "pnpm";
  else if (exists(dir, "yarn.lock")) runner = "yarn";
  else if (exists(dir, "bun.lockb", "bun.lock")) runner = "bun";
  const command = name => {
    if (runner === "npm") return name === "test" ? "npm test" : "npm run " + name;
    if (runner === "bun") return "bun run " + name;
    return runner + " " + name;
  };
  const source = "package.json, " + runner;
  const pick = (category, names) => {
    const name = names.find(n => typeof scripts[n] === "string");
    if (name) add(category, command(name), source);
  };
  if (typeof scripts.test === "string" && !/no test specified/.test(scripts.test)) add("test", command("test"), source);
  else pick("test", Object.keys(scripts).filter(n => /^test[:_-]/.test(n)));
  pick("lint", ["lint"]);
  pick("typecheck", ["typecheck", "type-check", "check-types", "types", "tsc"]);
  pick("build", ["build"]);
  pick("check", ["check"]);
}

function pythonCommands(dir, add) {
  const pyproject = readSmall(join(dir, "pyproject.toml"));
  const setupCfg = readSmall(join(dir, "setup.cfg"));
  const prefix = exists(dir, "uv.lock") ? "uv run " : exists(dir, "poetry.lock") ? "poetry run " : exists(dir, "pdm.lock") ? "pdm run " : "";
  const source = exists(dir, "pyproject.toml") ? "pyproject.toml" : "";
  if (/\[tool\.pytest|\bpytest\b/.test(pyproject) || /\[tool:pytest\]/.test(setupCfg) || exists(dir, "pytest.ini", "conftest.py")) {
    add("test", (prefix ? prefix + "python" : "python3") + " -m pytest", exists(dir, "pytest.ini") ? "pytest.ini" : source || "conftest.py");
  }
  if (exists(dir, "tox.ini")) add("test", "tox", "tox.ini");
  if (exists(dir, "noxfile.py")) add("test", "nox", "noxfile.py");
  if (/\[tool\.ruff/.test(pyproject) || exists(dir, "ruff.toml", ".ruff.toml")) add("lint", prefix + "ruff check .", source || "ruff.toml");
  if (/\[tool\.mypy/.test(pyproject) || exists(dir, "mypy.ini")) add("typecheck", prefix + "mypy .", source || "mypy.ini");
  if (/\[tool\.pyright/.test(pyproject) || exists(dir, "pyrightconfig.json")) add("typecheck", prefix + "pyright", source || "pyrightconfig.json");
}

const TARGETS = { test: "test", tests: "test", check: "check", lint: "lint", build: "build", typecheck: "typecheck", "type-check": "typecheck" };

function makeCommands(dir, add) {
  const makefile = exists(dir, "GNUmakefile", "Makefile", "makefile");
  if (makefile) {
    const text = readSmall(join(dir, makefile));
    for (const match of text.matchAll(/^([A-Za-z][A-Za-z0-9_.-]*)\s*:(?!=)/gm)) {
      if (TARGETS[match[1]]) add(TARGETS[match[1]], "make " + match[1], makefile);
    }
  }
  const justfile = exists(dir, "justfile", "Justfile", ".justfile");
  if (justfile) {
    const text = readSmall(join(dir, justfile));
    for (const match of text.matchAll(/^@?([A-Za-z][A-Za-z0-9_-]*)(?:\s+[^:=\n]*)?:(?!=)/gm)) {
      if (TARGETS[match[1]]) add(TARGETS[match[1]], "just " + match[1], justfile);
    }
  }
}

function toolchainCommands(dir, add) {
  if (exists(dir, "Cargo.toml")) {
    add("test", "cargo test", "Cargo.toml");
    add("lint", "cargo clippy", "Cargo.toml");
    add("build", "cargo build", "Cargo.toml");
  }
  if (exists(dir, "go.mod")) {
    add("test", "go test ./...", "go.mod");
    add("lint", "go vet ./...", "go.mod");
    add("build", "go build ./...", "go.mod");
  }
  if (exists(dir, "CMakeLists.txt")) {
    add("build", "cmake -S . -B build && cmake --build build", "CMakeLists.txt");
    add("test", "ctest --test-dir build", "CMakeLists.txt");
  }
}

// Setup steps say nothing about which checks matter, so they are skipped.
const SETUP_RE = /^(echo|cd|mkdir|export|pip3? install|python3? -m pip|npm (ci|install)|pnpm install|yarn( install)?$|apt(-get)? |sudo |brew |curl |wget |git (config|fetch|checkout)|corepack|rustup|source )/;

export function workflowRuns(dir, limit = 4) {
  const root = join(dir, ".github", "workflows");
  let files;
  try { files = readdirSync(root).filter(f => /\.ya?ml$/.test(f)).sort(); } catch { return []; }
  const runs = [];
  for (const file of files) {
    const lines = readSmall(join(root, file)).split("\n");
    for (let i = 0; i < lines.length && runs.length < limit; i++) {
      const match = lines[i].match(/^(\s*)(?:-\s+)?run:\s*(.*)$/);
      if (!match) continue;
      let command = match[2].trim();
      if (/^[|>][-+]?$/.test(command)) {
        command = "";
        for (let j = i + 1; j < lines.length; j++) {
          if (lines[j].trim()) { command = lines[j].trim(); break; }
        }
      }
      command = command.replace(/^["']|["']$/g, "");
      if (!command || command.startsWith("#") || SETUP_RE.test(command)) continue;
      if (command.length > 100) command = command.slice(0, 97) + "...";
      if (!runs.includes(command)) runs.push(command);
    }
    if (runs.length >= limit) break;
  }
  return runs;
}

const ORDER = ["test", "lint", "typecheck", "build", "check"];

export function detectCommands(dir) {
  const found = new Map();
  const add = (category, command, source) => {
    if (!found.has(category)) found.set(category, []);
    const list = found.get(category);
    if (!list.some(entry => entry.command === command) && list.length < 3) list.push({ command, source });
  };
  for (const probe of [packageCommands, pythonCommands, makeCommands, toolchainCommands]) {
    try { probe(dir, add); } catch { /* one unreadable manifest must not hide the rest */ }
  }
  const lines = [];
  for (const category of ORDER) {
    const list = found.get(category);
    if (!list) continue;
    lines.push(category + ": " + list.map(e => "\x60" + e.command + "\x60 (" + e.source + ")").join("; "));
  }
  return lines;
}

export async function detect(dir) {
  if (!dir) return "";
  try {
    if (!statSync(dir).isDirectory()) return "";
  } catch {
    return "";
  }
  const lines = [];
  const safe = fn => { try { return fn(); } catch { return ""; } };
  const gitLine = await git(dir);
  if (gitLine) lines.push(gitLine);
  const progress = safe(() => progressFile(dir));
  if (progress) lines.push("progress file: " + progress);
  const nested = safe(() => nestedAgents(dir));
  if (nested) lines.push(nested);
  const commands = safe(() => detectCommands(dir)) || [];
  lines.push(...commands);
  const runs = safe(() => workflowRuns(dir)) || [];
  if (runs.length) lines.push("CI runs: " + runs.map(r => "\x60" + r + "\x60").join("; "));
  if (!lines.length) return "";
  let text = "Project orientation, detected from the working directory at session start; verify before relying on it.";
  for (const line of lines) {
    const next = text + "\n- " + line;
    if (next.length > MAX_VALUE_CHARS) break;
    text = next;
  }
  return text;
}
