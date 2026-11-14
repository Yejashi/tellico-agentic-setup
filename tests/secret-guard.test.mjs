import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import guard from "../plugins/secret-guard/index.js";

// OpenCode keeps a hosted provider's key -- the one a --frontier lead uses --
// in its own credential store, which workers running "*": "allow" could read.
test("OpenCode's credential store is blocked for read and shell alike", async t => {
  const dir = mkdtempSync(join(tmpdir(), "tellico-secret-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const auth = join(dir, "share/opencode/auth.json");
  mkdirSync(join(dir, "share/opencode"), { recursive: true });
  writeFileSync(auth, "{}");
  const hooks = await guard.server();
  const before = (tool, args) => hooks["tool.execute.before"]({ tool }, { args });
  await assert.rejects(before("read", { filePath: auth }), /credential store/);
  await assert.rejects(before("bash", { command: `cat ${auth}` }), /credential store/);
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
