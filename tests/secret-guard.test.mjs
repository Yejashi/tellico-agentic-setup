import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import guard from "../plugins/secret-guard/index.js";

// OpenCode keeps hosted provider keys in its own credential store, which
// workers running "*": "allow" could read.
test("OpenCode's credential store is blocked for read and shell alike", async t => {
  const dir = mkdtempSync(join(tmpdir(), "tellico-secret-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const auth = join(dir, "share/opencode/auth.json");
  mkdirSync(join(dir, "share/opencode"), { recursive: true });
  writeFileSync(auth, "{}");
  let handler;
  await guard.setup({ tool: { hook: async (name, fn) => { handler = fn; return { dispose() {} }; } } });
  const before = async (tool, input) => handler({ tool, input });
  await assert.rejects(before("read", { filePath: auth }), /credential store/);
  await assert.rejects(before("bash", { command: `cat ${auth}` }), /credential store/);
  // The current spellings, shell and path, as well as the older ones.
  await assert.rejects(before("read", { path: auth }), /credential store/);
  await assert.rejects(before("shell", { command: `cat ${auth}` }), /credential store/);
  // Since 2.x the sign-ins live in its database.
  const db = join(dir, "share/opencode/opencode.db");
  writeFileSync(db, "");
  writeFileSync(db + "-wal", "");
  await assert.rejects(before("read", { filePath: db }), /credential store/);
  await assert.rejects(before("read", { filePath: db + "-wal" }), /credential store/);
  await assert.rejects(before("bash", { command: `sqlite3 ${db} "select value from credential"` }), /credential store/);
  await before("read", { filePath: join(dir, "share/opencode/config.json") });
  await before("bash", { command: "grep -rn opencode/auth.json ." });
});

// Every launcher exports keys into the environment the agent's shell
// inherits, so the environment is a credential store too.
test("process environments are blocked: /proc/*/environ, and env or printenv with no argument", async () => {
  let handler;
  await guard.setup({ tool: { hook: async (name, fn) => { handler = fn; return { dispose() {} }; } } });
  const before = async (tool, input) => handler({ tool, input });
  for (const path of ["/proc/self/environ", "/proc/1234/environ", "/proc/1/task/1/environ"]) {
    await assert.rejects(before("read", { path }), /process environment/);
  }
  for (const command of ["cat /proc/1234/environ", "strings /proc/*/environ", "tr '\\0' '\\n' < /proc/self/environ",
    "xargs -0 -n1 < /proc/$$/environ"]) {
    await assert.rejects(before("shell", { command }), /process environment/, command);
  }
  for (const command of ["env", "printenv", "env | grep -i key", "sudo env", "env -0", "printenv -0 | sort",
    "echo $(env)", "ls && env", "export -p", "export", "set | grep KEY", "declare -x", "typeset -x",
    "bash -c 'env | grep -i key'", "(env)", "printenv\n"]) {
    await assert.rejects(before("shell", { command }), error => {
      assert.match(error.message, /the whole environment/);
      assert.match(error.message, /printenv NAME/);
      return true;
    }, command);
  }
  // Naming a variable, or running a command under env, prints no keys.
  for (const command of ["printenv HOME", "env FOO=1 make test", "env -u KEY python3 x.py", "/usr/bin/env python3 x.py",
    "FOO=1 npm test", "git commit -m 'document env vars'", "grep -rn environ src", "cat .envrc",
    "printenv http_proxy https_proxy no_proxy HTTP_PROXY HTTPS_PROXY NO_PROXY", "set -euo pipefail", "export FOO=1",
    "declare -a items", "export -p FOO=1"]) {
    await before("shell", { command });
  }
  // The word env anywhere but in command position: a quoted message, a
  // heredoc body, an interpreter's -c/-e payload, a shebang being written.
  for (const command of [
    "git commit -m 'Read settings from the environment (env)'",
    "python3 - <<'EOF'\nenv = load()\nprint(env)\nEOF",
    "python3 -c 'import os; env=dict(os.environ); print(env)'",
    "node -e 'const env = process.env; console.log(Object.keys(env).length)'",
    "cat > run.sh <<'EOF'\n#!/usr/bin/env\nenv\nEOF\nchmod +x run.sh",
    "echo \"(env)\"",
  ]) {
    await before("shell", { command });
  }
  await before("read", { path: "/proc/self/status" });
});

test("the default export is OpenCode 2's { id, setup }", () => {
  assert.deepEqual(Object.keys(guard).sort(), ["id", "setup"]);
});
