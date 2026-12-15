// The shell reading behind index.js: which simple commands a command line
// runs, and whether one of them is on the refusal list. Kept apart from
// index.js so the plugin module exports nothing but its default.

import { resolve } from "node:path";

const HOME = process.env.HOME || "";

// Words, with operators as separate { op } tokens. Quotes are removed and
// their content kept as one word; a heredoc body is skipped, since it is data.
export function lex(command) {
  const tokens = [];
  let word = null;
  let i = 0;
  const pendingHeredocs = [];
  const flush = () => { if (word !== null) tokens.push(word); word = null; };
  const op = value => { flush(); tokens.push({ op: value }); };
  while (i < command.length) {
    const c = command[i];
    if (c === "'") {
      const end = command.indexOf("'", i + 1);
      const stop = end < 0 ? command.length : end;
      word = (word ?? "") + command.slice(i + 1, stop);
      i = stop + 1;
      continue;
    }
    if (c === '"') {
      let j = i + 1;
      let text = "";
      while (j < command.length && command[j] !== '"') {
        if (command[j] === "\\" && j + 1 < command.length) { text += command[j + 1]; j += 2; continue; }
        text += command[j];
        j++;
      }
      word = (word ?? "") + text;
      i = j + 1;
      continue;
    }
    if (c === "\\") {
      if (command[i + 1] === "\n") { i += 2; continue; }
      word = (word ?? "") + (command[i + 1] ?? "");
      i += 2;
      continue;
    }
    if (c === "#" && word === null) {
      while (i < command.length && command[i] !== "\n") i++;
      continue;
    }
    if (c === "\n") {
      op(";");
      i++;
      // Skip the bodies of heredocs that started on the line just ended.
      while (pendingHeredocs.length) {
        const { delimiter, strip } = pendingHeredocs.shift();
        while (i < command.length) {
          const end = command.indexOf("\n", i);
          const line = command.slice(i, end < 0 ? command.length : end);
          i = end < 0 ? command.length : end + 1;
          if ((strip ? line.replace(/^\t+/, "") : line) === delimiter) break;
        }
      }
      continue;
    }
    if (c === "<" && command[i + 1] === "<" && command[i + 2] !== "<") {
      flush();
      i += 2;
      let strip = false;
      if (command[i] === "-") { strip = true; i++; }
      while (command[i] === " " || command[i] === "\t") i++;
      let delimiter = "";
      while (i < command.length && !/[\s;&|()<>]/.test(command[i])) {
        if (command[i] !== "'" && command[i] !== '"' && command[i] !== "\\") delimiter += command[i];
        i++;
      }
      if (delimiter) pendingHeredocs.push({ delimiter, strip });
      continue;
    }
    if (c === "$" && command[i + 1] === "(") { op("$("); i += 2; continue; }
    if (c === ";" || c === "&" || c === "|" || c === "(" || c === ")" || c === "\x60") { op(c); i++; continue; }
    if (c === ">" || c === "<") {
      // A redirection: the operator and its target are not arguments.
      flush();
      i++;
      if (command[i] === ">" || command[i] === "&" || command[i] === "<") i++;
      while (command[i] === " " || command[i] === "\t") i++;
      while (i < command.length && !/[\s;&|()<>]/.test(command[i])) i++;
      continue;
    }
    if (c === " " || c === "\t" || c === "\r") { flush(); i++; continue; }
    word = (word ?? "") + c;
    i++;
  }
  flush();
  return tokens;
}

// The simple commands in a command line, as arrays of words.
export function simpleCommands(command) {
  const out = [];
  let current = [];
  for (const token of lex(command)) {
    if (typeof token === "string") current.push(token);
    else {
      if (current.length) out.push(current);
      current = [];
    }
  }
  if (current.length) out.push(current);
  return out;
}

const PREFIXES = new Set(["sudo", "command", "exec", "time", "nice", "nohup", "doas"]);

// Drops leading VAR=value assignments and wrappers such as sudo. Exported as
// commandWords for plugins/secret-guard, which reads command lines the same way.
export function strip(words) {
  let i = 0;
  while (i < words.length) {
    const w = words[i];
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(w)) { i++; continue; }
    if (PREFIXES.has(w)) {
      i++;
      // sudo -u user, nice -n 10: skip the wrapper's own options.
      while (i < words.length && words[i].startsWith("-")) {
        if (/^-(u|g|n|C)$/.test(words[i])) i++;
        i++;
      }
      continue;
    }
    break;
  }
  return words.slice(i);
}

export const commandWords = strip;

const base = word => word.split("/").pop();

// Short flags written together (-fd) as single letters.
function shortFlags(args) {
  const letters = new Set();
  for (const a of args) if (/^-[A-Za-z]+$/.test(a)) for (const c of a.slice(1)) letters.add(c);
  return letters;
}

const has = (args, ...names) => args.some(a => names.includes(a));

const GIT_VALUE_OPTIONS = new Set(["-C", "-c", "--git-dir", "--work-tree", "--namespace", "--exec-path", "--config-env"]);

function gitSubcommand(args) {
  let i = 0;
  while (i < args.length && args[i].startsWith("-")) {
    if (GIT_VALUE_OPTIONS.has(args[i])) i++;
    i++;
  }
  return { sub: args[i], rest: args.slice(i + 1) };
}

// The alternative for every command that would discard uncommitted work. It
// must agree with the prompts: no stash, no other reset, nothing that also
// takes changes that are not the agent's own.
const KEEP_OTHERS = "inspect with git status and git diff; undo only your own edits, with the edit tool, and leave every other change alone";

function block(what, instead) {
  return { what, instead };
}

function checkGit(args) {
  const { sub, rest } = gitSubcommand(args);
  const dashdash = rest.indexOf("--");
  const options = dashdash < 0 ? rest : rest.slice(0, dashdash);
  const flags = shortFlags(options);
  switch (sub) {
    case "reset":
      if (has(options, "--hard"))
        return block("git reset --hard discards every uncommitted change in the tree",
          KEEP_OTHERS);
      return null;
    case "checkout": {
      // --ours/--theirs take one side of a merge conflict for the named
      // paths: conflict resolution, not a way to discard work.
      if (has(options, "--ours", "--theirs")) return null;
      const pathspec = dashdash >= 0 && rest.length > dashdash + 1;
      if (pathspec || has(options, ".", "./", ":/", "*"))
        return block("git checkout with a pathspec overwrites uncommitted changes in those files",
          KEEP_OTHERS);
      return null;
    }
    case "restore": {
      const staged = has(options, "--staged") || flags.has("S");
      const worktree = has(options, "--worktree") || flags.has("W");
      if (!staged || worktree)
        return block("git restore of the working tree overwrites uncommitted changes",
          "git restore --staged <path> only unstages; " + KEEP_OTHERS);
      return null;
    }
    case "clean": {
      const dry = has(options, "--dry-run") || flags.has("n");
      const force = has(options, "--force") || flags.has("f") || flags.has("x") || flags.has("X");
      if (force && !dry)
        return block("git clean deletes untracked files, which git cannot bring back",
          "run git clean -n to list them, then remove only the specific files you created");
      return null;
    }
    case "push": {
      if (process.env.TELLICO_ALLOW_FORCE_PUSH === "1") return null;
      const force = flags.has("f")
        || options.some(a => a === "--force" || a.startsWith("--force-with-lease") || a === "--force-if-includes" || a === "--mirror")
        || options.some(a => /^\+\S/.test(a));
      if (force)
        return block("a force push rewrites the remote branch and can destroy other people's commits",
          "push normally; if it is rejected, report that and ask the user");
      return null;
    }
    case "commit": {
      let noVerify = has(options, "--no-verify");
      // -n is --no-verify; in a cluster, letters after m/F/C/c/t are a value,
      // and so is the word after one of those on its own (-m "-nothing").
      for (let k = 0; k < options.length; k++) {
        const a = options[k];
        if (/^-[mFCct]$/.test(a) || /^--(message|file|reuse-message|reedit-message|template|author|date|fixup|squash|trailer|cleanup)$/.test(a)) { k++; continue; }
        if (!/^-[A-Za-z]+$/.test(a)) continue;
        for (const c of a.slice(1)) {
          if ("mFCct".includes(c)) break;
          if (c === "n") noVerify = true;
        }
      }
      if (noVerify)
        return block("git commit --no-verify skips the repository's own hooks",
          "commit without it and fix what the hooks report");
      return null;
    }
    case "branch": {
      const del = flags.has("d") || has(options, "--delete");
      if (flags.has("D") || (del && (flags.has("f") || has(options, "--force"))))
        return block("git branch -D deletes a branch even when its commits are merged nowhere",
          "git branch -d refuses an unmerged branch; leave it, or ask the user");
      return null;
    }
    case "stash":
      if (rest[0] === "drop" || rest[0] === "clear")
        return block("dropping a stash deletes work that exists nowhere else",
          "leave the stash; git stash list and git stash show -p inspect it");
      return null;
    default:
      return null;
  }
}

// /, the home directory and its ancestors, and the session's own root and its
// ancestors: removing any of them is never the task.
function protectedTarget(target, cwd, root) {
  let path = target;
  if (path === "~" || path.startsWith("~/")) path = HOME + path.slice(1);
  else if (path === "$HOME" || path.startsWith("$HOME/")) path = HOME + path.slice(5);
  else if (path === "\x24{HOME}" || path.startsWith("\x24{HOME}/")) path = HOME + path.slice(7);
  if (!path || path.includes("$")) return false;
  if (path === "*" || path === "./*") path = ".";
  else if (path.endsWith("/*")) path = path.slice(0, -2) || "/";
  if (!path.startsWith("/")) {
    if (!cwd) return false;
    path = resolve(cwd, path);
  } else path = resolve(path);
  if (path === "/") return true;
  const prefix = path + "/";
  return [HOME, root].filter(Boolean).map(p => resolve(p)).some(g => g === path || g.startsWith(prefix));
}

function checkRm(args, cwd, root) {
  const options = [];
  const targets = [];
  let ended = false;
  for (const a of args) {
    if (!ended && a === "--") { ended = true; continue; }
    if (!ended && a.startsWith("-") && a !== "-") options.push(a);
    else targets.push(a);
  }
  const flags = shortFlags(options);
  const recursive = flags.has("r") || flags.has("R") || has(options, "--recursive");
  if (!recursive) return null;
  if (has(options, "--no-preserve-root") || targets.some(t => protectedTarget(t, cwd, root)))
    return block("rm -r here would delete the root filesystem, the home directory or the whole working repository",
      "remove the specific files or build directories you created, by their own paths");
  return null;
}

const KILL_TARGET = /^(python[0-9.]*|node|nodejs)$/;

function checkKill(name, args) {
  const patterns = args.filter(a => !a.startsWith("-"));
  if (patterns.some(p => KILL_TARGET.test(p)))
    return block(name + " " + patterns.join(" ") + " kills every such process on the machine, including the user's own servers and tools",
      "kill the process you started by its PID (kill <pid>), or pkill -f with the full script path or a distinctive argument");
  return null;
}

function checkDocker(args) {
  const words = args.filter(a => !a.startsWith("-"));
  if (words[0] === "system" && words[1] === "prune")
    return block("docker system prune deletes every stopped container, unused network, image and build cache on the host",
      "remove the specific containers or images you created, by name");
  if (words[0] === "volume" && (words[1] === "rm" || words[1] === "remove" || words[1] === "prune"))
    return block("removing docker volumes deletes the data in them",
      "leave the volumes; ask the user if one really has to go");
  return null;
}

const SHELLS = new Set(["sh", "bash", "dash", "zsh", "ksh"]);

// The first refusal for a command line, or null. cwd is where the command
// starts; root is the session's directory.
export function judge(command, { cwd = "", root = "" } = {}, depth = 0) {
  if (typeof command !== "string" || !command) return null;
  let here = cwd;
  for (const raw of simpleCommands(command)) {
    const words = strip(raw);
    if (!words.length) continue;
    const name = base(words[0]);
    const args = words.slice(1);
    let found = null;
    if (name === "cd" || name === "pushd" || name === "popd") here = ""; // relative paths are unknown from here on
    else if (name === "git") found = checkGit(args);
    else if (name === "rm") found = checkRm(args, here, root);
    else if (name === "pkill" || name === "killall") found = checkKill(name, args);
    else if (name === "docker" || name === "podman") found = checkDocker(args);
    else if (SHELLS.has(name) && depth < 2) {
      const at = args.indexOf("-c");
      if (at >= 0 && typeof args[at + 1] === "string") found = judge(args[at + 1], { cwd: here, root }, depth + 1);
    }
    if (found) return found;
  }
  return null;
}
