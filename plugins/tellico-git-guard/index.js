// Blocks the few shell commands that destroy work in one step, and names the
// safe alternative in the refusal.
//
// Why: every Tellico agent runs its shell with "*": "allow", and OpenCode's
// permission.bash matches literal command strings, so a pattern cannot tell
// "git checkout main" from "git checkout -- ." or see through "git -C dir" and
// "sudo". The core prompt asks agents never to revert, stash or delete
// changes they did not make, but a prompt is advice. The coding-agent incident
// record is consistent about what goes wrong when the advice is not taken: a
// "git reset --hard" or "git checkout ." to "start clean" that wipes the
// user's uncommitted work, "git clean -fdx" taking untracked files with it,
// a force push over a shared branch, "pkill -f python" killing the user's own
// servers (and here, on the gateway host, the gateway), and "rm -rf" pointed
// at the wrong root. None of those is undoable from inside the session.
//
// A throw in execute.before blocks the call and the model sees the message
// (verified on OpenCode 2.5.0), so the refusal says what to do instead.
//
// Allowlist-first like every guard here: the command is tokenised as POSIX
// shell (quotes, operators, $( ), heredocs), and only a simple command this
// can read with certainty is refused. Anything it cannot judge -- a variable
// as the command name, eval, an alias -- runs. TELLICO_GIT_GUARD=0 turns the
// guard off; TELLICO_ALLOW_FORCE_PUSH=1 allows force pushes only.

import { resolve } from "node:path";
import { judge } from "./judge.js";

function stringArg(args, key) {
  const value = args && typeof args === "object" ? args[key] : undefined;
  return typeof value === "string" ? value : "";
}

async function setup(context) {
  const root = (context && context.location && context.location.directory) || "";
  const registration = await context.tool.hook("execute.before", (event) => {
    if (process.env.TELLICO_GIT_GUARD === "0") return;
    const tool = (event && event.tool) || "";
    if (tool !== "shell" && tool !== "bash") return;
    const input = event && event.input;
    let found = null;
    try {
      const top = root || process.cwd();
      const workdir = stringArg(input, "workdir") || stringArg(input, "cwd");
      found = judge(stringArg(input, "command"), { cwd: workdir ? resolve(top, workdir) : top, root: top });
    } catch {
      return; // A command this cannot read runs.
    }
    if (found) {
      throw new Error(
        "[git-guard] blocked: " + found.what + ". Instead: " + found.instead + ". " +
          "This harness blocks it even when the user asked for it: if they did, tell them it is blocked here and give them the exact command to run themselves.",
      );
    }
  });
  return () => registration.dispose();
}

export default {
  id: "tellico-git-guard",
  setup,
};
