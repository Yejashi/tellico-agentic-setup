// Hard-blocks a worker from reading this setup's own credentials, and the
// usual secret files of whatever repository the session is working in.
//
// This cannot be done in config. OpenCode's permission schema gates edit,
// bash, webfetch, doom_loop and external_directory, but there is no
// pattern gate for the read tool at all, and permission.bash matches literal
// command strings rather than what a command resolves to. Both workers run
// "*": "allow", so without this plugin `read ~/.config/tellico-qwen/api-key`
// or `cat` of the same file succeeds, the key lands in the worker's report,
// and from there in the lead's context and possibly in .agent/PLANS.md on
// disk. A throw in the before-execute hook aborts the call instead.
//
// OpenCode 2 refuses a bare file ("configured plugin path must be a
// directory"), which is why this is index.js in a directory with a
// package.json, and it reads `setup` from the default export. The tools are
// `shell` and `read` (argument `path`), but the older spellings `bash` and
// `filePath` are checked too: OpenCode carries a legacy-argument normalizer,
// and whether this hook sees arguments before or after it is unverified, so
// dropping them could open a hole while keeping them costs nothing.
//
// It also blocks dumping environments -- /proc/<pid>/environ, and env,
// printenv, export -p or a bare set -- because every Tellico launcher exports keys
// into the environment the agent's shell inherits, so "env | grep -i key" is
// the one-step way to find a credential without naming a file.
//
// Allowlist-first, like every other check here: a form this cannot recognise
// (a shell variable holding the path, say) is allowed through rather than
// guessed at. Under-enforcing is the intended failure mode.

import { existsSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";

const HOME = process.env.HOME || "";

// This setup's own secrets. Matched on the tail of the path, so every
// spelling of the same file is caught: absolute, ~-relative, or $HOME.
const TELLICO_SECRET_RE = /tellico-qwen\/(api-key|client\.env)(\.[A-Za-z0-9_.-]+)?$/;

// Secrets of the repository under work. .env.example and friends are never
// secret-bearing and stay readable.
const ENV_EXAMPLE_RE = /(^|\/)\.env\.(example|sample|template)(\.[A-Za-z0-9_-]+)?$/;
const ENV_SECRET_RE = /(^|\/)\.env(\.[A-Za-z0-9_-]+)?$/;

// Private halves of SSH keys. The tunnel's device key is as sensitive as the
// API key. .pub is public by definition and stays readable.
const SSH_PRIVATE_RE = /(^|\/)\.ssh\/(id_[A-Za-z0-9_-]+|[A-Za-z0-9_.-]+_(rsa|dsa|ecdsa|ed25519))$/;

// OpenCode's own credential stores, where "opencode auth login" keeps any
// hosted provider's key or sign-in the user has made: auth.json, and since 2.x its database ($XDG_DATA_HOME/opencode/
// opencode.db, table credential), with SQLite's -wal/-shm beside it.
const OPENCODE_AUTH_RE = /(^|\/)opencode\/(auth\.json|opencode\.db(-wal|-shm|-journal)?)$/;

// Another process's environment, or this one's: the API key, the gateway key
// and any token the user exported live there, so /proc/<pid>/environ is a
// credential file in all but name. Matched without checking that it exists,
// because "$$", "self" and "*" all reach a real one.
const PROC_ENVIRON_RE = /^\/proc\/[^/\s]+\/(task\/[^/\s]+\/)?environ$/;

// A command only reads a file if it hands it to something that prints bytes.
const READ_UTIL_RE =
  /(^|[|&;(\s])(cat|bat|less|more|head|tail|grep|egrep|fgrep|rg|ag|awk|sed|sort|uniq|cut|nl|tr|xxd|od|strings|base64|cp|tee|dd|install|scp|sqlite3)([\s]|$)/;
const PY_OPEN_RE = /python[0-9.]*\s+-c|open\s*\(|readFileSync|read_text/;

function expandHome(path) {
  if (!HOME) return path;
  if (path.startsWith("~/")) return HOME + path.slice(1);
  if (path.startsWith("$HOME/")) return HOME + path.slice(5);
  if (path.startsWith("${HOME}/")) return HOME + path.slice(7);
  return path;
}

function secretKind(path) {
  if (!path) return null;
  const resolved = expandHome(path);
  if (PROC_ENVIRON_RE.test(resolved)) return "a process environment";
  if (TELLICO_SECRET_RE.test(resolved)) return "a Tellico credential";
  if (SSH_PRIVATE_RE.test(resolved)) return "an SSH private key";
  if (OPENCODE_AUTH_RE.test(resolved)) return "OpenCode's credential store";
  if (ENV_EXAMPLE_RE.test(resolved)) return null;
  if (ENV_SECRET_RE.test(resolved)) return "a .env secret file";
  return null;
}

// A word that merely looks like a secret path is not one. `grep -rn
// "tellico-qwen/api-key" .` names the path as a pattern to search for and
// reads nothing, while ~/.config/tellico-qwen/api-key is the file itself. The
// difference is whether the word resolves to something that exists, so that
// is the test. A path that does not exist has no bytes to leak.
function resolvesToFile(word) {
  const expanded = expandHome(word);
  try {
    const path = isAbsolute(expanded) ? expanded : resolve(process.cwd(), expanded);
    return existsSync(path);
  } catch {
    return false;
  }
}

// env and printenv with nothing to run and no variable named print every
// variable, keys and tokens included -- "env | grep -i key" is the usual way
// an agent goes looking for a credential. "printenv HOME", "env FOO=1 make"
// and "env -u KEY cmd" name or run something and stay allowed. So do set,
// export and declare when they name or assign something; bare, or as
// "export -p" / "declare -x", they list the environment too.
//
// The command line is read with git-guard's POSIX shell reader (judge.js:
// quotes, operators, $( ), heredoc bodies skipped), and only words in command
// position count: "git commit -m '... (env)'", a heredoc line "env = load()",
// "python3 -c 'env = os.environ'" and "#!/usr/bin/env" never do. The reader
// is loaded in setup; when it cannot be, this check is skipped rather than
// guessed at.
const ENV_VALUE_OPTIONS = new Set(["-u", "--unset", "-C", "--chdir"]);
const SHELLS = new Set(["sh", "bash", "dash", "zsh", "ksh"]);
let shellReader = null;

function envDumps(name, args) {
  if (name === "printenv") return !args.some(a => !a.startsWith("-"));
  if (name === "env") {
    for (let k = 0; k < args.length; k++) {
      const a = args[k];
      if (a === "-S" || a === "--split-string" || a.startsWith("--split-string=")) return false;
      if (ENV_VALUE_OPTIONS.has(a)) { k++; continue; }
      if (a.startsWith("-")) continue;
      if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(a)) continue;
      return false; // runs a command
    }
    return true;
  }
  if (name === "export") return args.every(a => a === "-p");
  if (name === "set") return args.length === 0;
  if (name === "declare" || name === "typeset") return args.every(a => a.startsWith("-"));
  return false;
}

function dumpsEnvironment(command, depth = 0) {
  if (!shellReader || typeof command !== "string" || !command) return false;
  for (const raw of shellReader.simpleCommands(command)) {
    const words = shellReader.commandWords(raw);
    if (!words.length) continue;
    const name = words[0].split("/").pop();
    const args = words.slice(1);
    if (envDumps(name, args)) return true;
    if (SHELLS.has(name) && depth < 2) {
      const at = args.indexOf("-c");
      if (at >= 0 && dumpsEnvironment(args[at + 1], depth + 1)) return true;
    }
  }
  return false;
}

// Whitespace-split is enough: a path that reaches a read utility as its own
// word is the case worth blocking, and an embedded one (open('.env')) is
// caught because the same split strips the quotes and brackets around it.
function commandSecretKind(command) {
  if (!command) return null;
  // Any mention of an environ file as its own word: there is no harmless
  // reason to name one, and xargs, tr or a redirection read it as well as cat.
  for (const word of command.split(/[\s'"(),;|&><]+/)) {
    if (PROC_ENVIRON_RE.test(word)) return "a process environment";
  }
  try {
    if (dumpsEnvironment(command)) return "the whole environment";
  } catch {
    // A command line the reader cannot follow is not judged for this.
  }
  if (!READ_UTIL_RE.test(command) && !PY_OPEN_RE.test(command)) return null;

  for (const word of command.split(/[\s'"(),;|&><]+/)) {
    const kind = secretKind(word);
    if (kind && resolvesToFile(word)) return kind;
  }
  return null;
}

function stringArg(args, key) {
  if (!args || typeof args !== "object") return "";
  const value = args[key];
  return typeof value === "string" ? value : "";
}

// Throws to block the call.
function guard(tool, args) {
  if (tool === "read") {
    const filePath = stringArg(args, "filePath") || stringArg(args, "path");
    const kind = secretKind(filePath);
    if (kind) {
      throw new Error(
        `[secret-guard] blocked: ${filePath} is ${kind}. ` +
          "Report that you need it rather than reading it; never quote a " +
          "credential into a report, a plan file or a commit.",
      );
    }
  }

  if (tool === "bash" || tool === "shell") {
    const command = stringArg(args, "command");
    const kind = commandSecretKind(command);
    if (kind) {
      throw new Error(
        `[secret-guard] blocked: this command reads ${kind}. ` +
          (kind === "the whole environment"
            ? "Name the variable you need instead (printenv NAME), and never print one that holds a key or token; "
            : "Report that you need it rather than reading it; ") +
          "never quote a credential into a report, a plan file or a commit.",
      );
    }
  }
}

// Hooks are registered on the context, and the event carries the tool name
// and its (mutable) input together.
async function setup(context) {
  try {
    shellReader = await import(new URL("../tellico-git-guard/judge.js", import.meta.url).href);
    if (typeof shellReader.simpleCommands !== "function" || typeof shellReader.commandWords !== "function") shellReader = null;
  } catch {
    shellReader = null;
  }
  const registration = await context.tool.hook("execute.before", (event) => {
    guard((event && event.tool) || "", event && event.input);
  });
  return () => registration.dispose();
}

export default {
  id: "tellico-secret-guard",
  setup,
};
