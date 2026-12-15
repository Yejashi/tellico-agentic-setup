import assert from "node:assert/strict";
import { test } from "node:test";

import plugin from "../plugins/tellico-git-guard/index.js";
import { judge } from "../plugins/tellico-git-guard/judge.js";

const ROOT = "/work/repo";

async function hook(t, directory = ROOT) {
  let handler;
  await plugin.setup({
    location: { directory },
    tool: { hook: async (name, fn) => { assert.equal(name, "execute.before"); handler = fn; return { dispose() {} }; } },
  });
  return async (tool, input) => handler({ tool, input });
}

function withEnv(t, name, value) {
  const saved = process.env[name];
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
  t.after(() => {
    if (saved === undefined) delete process.env[name];
    else process.env[name] = saved;
  });
}

const blocked = (command, cwd = ROOT) => judge(command, { cwd, root: ROOT }) !== null;

test("commands that destroy uncommitted work are refused, with the safe alternative", async t => {
  withEnv(t, "TELLICO_GIT_GUARD", undefined);
  withEnv(t, "TELLICO_ALLOW_FORCE_PUSH", undefined);
  const run = await hook(t);
  await assert.rejects(run("shell", { command: "git reset --hard HEAD~1" }), error => {
    assert.match(error.message, /^\[git-guard\] blocked: git reset --hard/);
    assert.match(error.message, /Instead: inspect with git status and git diff; undo only your own edits/);
    // The alternative must not be one the prompts forbid.
    assert.doesNotMatch(error.message, /stash|--keep|--mixed|rebase/);
    return true;
  });
  await assert.rejects(run("shell", { command: "git push --force" }), error => {
    assert.match(error.message, /Instead: push normally; if it is rejected, report that and ask the user/);
    assert.doesNotMatch(error.message, /rebase|merge/);
    return true;
  });
  // The older tool name is covered too.
  await assert.rejects(run("bash", { command: "git checkout -- src/a.py" }), /\[git-guard\]/);
  for (const command of [
    "git checkout .",
    "git checkout HEAD -- a.txt",
    "git restore src/a.py",
    "git restore --staged --worktree a.py",
    "git clean -fd",
    "git clean -fdx",
    "git clean -x -f",
    "git commit --no-verify -m wip",
    "git commit -nm wip",
    "git branch -D feature",
    "git branch --delete --force feature",
    "git stash drop",
    "git stash clear",
  ]) assert.ok(blocked(command), command);
});

test("force pushes are refused unless TELLICO_ALLOW_FORCE_PUSH=1", t => {
  withEnv(t, "TELLICO_ALLOW_FORCE_PUSH", undefined);
  for (const command of ["git push --force", "git push -f origin main", "git push -uf origin x",
    "git push --force-with-lease", "git push --force-with-lease=main:abc origin main", "git push origin +main"]) {
    assert.ok(blocked(command), command);
  }
  assert.ok(!blocked("git push origin main"));
  assert.ok(!blocked("git push -u origin feature"));
  process.env.TELLICO_ALLOW_FORCE_PUSH = "1";
  assert.ok(!blocked("git push --force-with-lease"));
});

test("rm -r of /, the home directory or the repository root is refused; anything narrower runs", t => {
  // HOME is read once at import, so this uses the real one.
  const home = judge("rm -rf ~", { cwd: ROOT, root: ROOT });
  assert.ok(home || !process.env.HOME, "rm -rf ~");
  for (const command of ["rm -rf /", "rm -rf /*", "sudo rm -rf --no-preserve-root /", "rm -rf .", "rm -rf ./",
    "rm -rf *", "rm -fr /work/repo", "rm -Rf /work", "rm -r -f ..", "rm -rf -- ."]) {
    assert.ok(blocked(command), command);
  }
  for (const command of ["rm -rf build", "rm -rf ./dist node_modules", "rm -rf /work/repo/target",
    "rm -f .", "rm -rf /tmp/scratch", "rm -rf \"$TMPDIR/x\"", "cd build && rm -rf ."]) {
    assert.ok(!blocked(command), command);
  }
  // A relative target is judged against the tool's own workdir.
  assert.ok(!blocked("rm -rf .", "/work/repo/build"));
});

test("killing every python or node process and pruning docker are refused", () => {
  for (const command of ["pkill -f python", "pkill -9 -f node", "pkill python3", "killall node", "killall -9 python3.12",
    "docker system prune -af", "docker volume rm data", "docker volume prune", "sudo docker system prune"]) {
    assert.ok(blocked(command), command);
  }
  for (const command of ["pkill -f 'python server.py'", "pkill -f uvicorn", "kill 4242", "docker ps",
    "docker rm -f mycontainer", "docker volume ls"]) {
    assert.ok(!blocked(command), command);
  }
});

test("ordinary git and shell commands run", async t => {
  withEnv(t, "TELLICO_GIT_GUARD", undefined);
  const run = await hook(t);
  for (const command of [
    "git status --short", "git diff", "git log --oneline -10", "git checkout main", "git checkout -b fix",
    "git switch -c fix", "git restore --staged a.py", "git reset --soft HEAD~1", "git reset", "git clean -n",
    "git commit -am 'reset --hard was wrong'", "git commit -m -nothing", "git stash", "git stash pop",
    "git checkout --ours -- x.py", "git checkout --theirs x.py", "git checkout --theirs -- a.py b.py",
    "git branch -d merged", "git push", "git add -A && git commit -m x",
  ]) await run("shell", { command });
  await run("read", { path: "a.txt" });
  await run("shell", {});
  await run("shell", null);
});

test("the command is read as shell: quotes, operators, wrappers, sh -c, comments and heredocs", () => {
  assert.ok(blocked("npm test && git reset --hard"));
  assert.ok(blocked("ls; git clean -fd"));
  assert.ok(blocked("echo $(git stash drop)"));
  assert.ok(blocked("FOO=1 sudo -u me git push -f"));
  assert.ok(blocked("git -C /work/repo reset --hard"));
  assert.ok(blocked("git -c core.editor=true reset --hard"));
  assert.ok(blocked("bash -c 'git reset --hard'"));
  assert.ok(blocked("/usr/bin/git reset --hard"));
  // Text that only mentions a command does not run it.
  assert.ok(!blocked("echo 'git reset --hard'"));
  assert.ok(!blocked("git log --grep='reset --hard'"));
  assert.ok(!blocked("git status # then git reset --hard"));
  assert.ok(!blocked("cat > notes.md <<'EOF'\nnever run git reset --hard\nrm -rf /\nEOF\ngit status"));
  assert.ok(blocked("cat > notes.md <<EOF\nx\nEOF\ngit reset --hard"));
});

test("TELLICO_GIT_GUARD=0 turns it off", async t => {
  withEnv(t, "TELLICO_GIT_GUARD", "0");
  const run = await hook(t);
  await run("shell", { command: "git reset --hard" });
});

test("the default export is OpenCode 2's { id, setup }", () => {
  assert.deepEqual(Object.keys(plugin).sort(), ["id", "setup"]);
});
