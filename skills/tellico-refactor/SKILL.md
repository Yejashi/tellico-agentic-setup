---
name: tellico-refactor
description: "Load before renaming a symbol across files, moving or splitting modules, changing a signature that many places call, or migrating code to a new API or library version."
---

# Multi-file refactors and migrations

There is no language server here, so the inventory comes from rg, the rewrite from a script, and the safety from gates you run after each batch. Dozens of hand edits from memory is the slow, error-prone way.

1. **Record a baseline before touching anything.** Run the project's tests, build and type check and keep the result: [shell: T=/tmp/opencode/$OPENCODE_SESSION_ID; mkdir -p $T; python3 -m pytest -q > $T/before.txt 2>&1; tail -n 3 $T/before.txt]. Failures that already exist are not yours, but you need to know them to compare later. Check `git status --short`; if there is unrelated uncommitted work, leave it alone and keep your changes separable.

2. **Inventory every occurrence, including outside the code.**
   - Whole-word matches with line numbers: `rg -n -w 'OldName' --hidden -g '!.git'`
   - Case and separator variants: `rg -n -i 'old[_-]?name'` (catches old_name, oldName, old-name, OLD_NAME)
   - Places a plain search misses: string-based lookups (`getattr(obj, "old_name")`, registries keyed by name, `importlib`), `__all__` and re-exports, entry points in `pyproject.toml` or `package.json`, Makefile, Dockerfile, CI YAML, docs, config files, templates, fixtures, test snapshots.
   Save the file list and its size: `rg -l -w 'OldName' > $T/refactor-files.txt; wc -l < $T/refactor-files.txt` (with the `T=` prefix from step 1). Classify each hit as rename, keep (a different meaning, a public external name, a changelog entry) or unsure, and resolve the unsure ones by reading them.

3. **Order the work so the tree keeps working.** Add the new name or API, move callers over, then remove the old one. Leave no shim for internal names. For a name that code outside the repository may import (a published package, a public API, a serialized field), keep the old name (an alias such as `OldName = NewName`, or a re-export) only if the task or the repository's existing practice does; otherwise remove it and say so in the report.

4. **Rewrite with a script when there are more than about five sites.**
   - A pure word rename across the inventory: [shell: rg -l -0 -w 'old_fn' src tests | xargs -0 sed -i 's/\bold_fn\b/new_fn/g']. The `\b` boundaries leave longer names such as `old_fn_extra` untouched (checked). This needs GNU sed; on macOS, use the Python script below.
   - Anything conditional: a short Python script that reads each file, applies a regex, and prints a count per file. Run it once in report-only mode, compare the counts with the inventory, then let it write.
   - Argument reordering or other structural changes: regex is unsafe. Use a syntax-aware tool if one is installed (`command -v ast-grep comby`; read its `--help` before relying on it), otherwise edit each call site with the edit tool, ticking them off the inventory list.
   Use the edit tool for the few places where the surrounding context matters, with a short, unique oldString copied from a fresh read.

5. **Gate after every batch, cheapest check first.**
   - Python: `python3 -m compileall -q src` (non-zero exit on a syntax error), `python3 -c "import pkg"`, then the tests.
   - TypeScript: the project's type-check script, or `node_modules/.bin/tsc --noEmit -p .`; never bare `npx tsc`, which downloads an unrelated package when TypeScript is not installed. If the binary is missing, report the check as not run. Plain JavaScript: `node --check file.js`.
   - Rust: `cargo check --all-targets`. Go: `go build ./... && go vet ./...`.
   - Then the tests, compared with the baseline from step 1.
   Then check what is left: `rg -n -w 'OldName'` should show only the hits you chose to keep.

6. **Sanity-check the diff.**
   - `git diff --stat`: the files touched should match the inventory, and a rename should add and remove about the same number of lines.
   - Changed lines that are not part of the rename: `git diff -U0 | rg '^[-+]' | rg -v '^(\+\+\+|---) ' | rg -v 'old_fn|new_fn'` should print nothing, or only changes you intended.
   - Skim the whole diff once; mass rewrites sometimes touch strings, comments or vendored files they should not.

7. **Moving and splitting modules.** Use `git mv old/path.py new/path.py` so history follows. Update imports, relative imports, package data paths and `__init__.py` exports, then search for the old dotted and slashed paths: `rg -n 'pkg\.old_module|pkg/old_module'`. Keep a re-export at the old location only under the rule in step 3.

8. **API and library migrations.** Read the target version's migration guide and changelog (the tellico-research skill has the lookup recipe), confirm the installed version, and pin it. Migrate one call pattern at a time, each with its own inventory and gate. Turn deprecation warnings into errors to find stragglers: `python3 -m pytest -q -W error::DeprecationWarning` (Python), `node --throw-deprecation` (Node).

9. **Keep behaviour identical.** A refactor changes structure, not results. If the existing tests are thin, first pin the current behaviour: run the old code over representative inputs, save the outputs, and compare the new code's outputs against them after the change. For refactors specified by a proposal or spec, check that every name it lists exists and is exported, with an import probe per name.

10. **Report:** the inventory count against the number of sites rewritten, the `git diff --stat` file count, what was deliberately kept and why (each leftover `rg` match explained), the gate commands with their results compared with the baseline, and any old name kept or removed under step 3.
