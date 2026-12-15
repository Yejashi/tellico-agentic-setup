---
name: tellico-review
description: "Load when asked to review a diff, branch, pull request or another agent's work, or before handing back a large change of your own; checks the change against its acceptance criteria and reports correctness findings with path:line evidence."
---

# Reviewing a change

A review answers one question: does this change do what was asked, correctly, without breaking anything else? Style is out of scope unless the user asks for it. Reviewing is read-only: do not edit code unless asked to fix what you find.

1. **Write down what "correct" means before reading the code.** Collect the acceptance criteria: the task or issue text, the PR description, the spec or proposal, and any docs they link. Turn them into a checklist of every concrete requirement: each named function, class, export, CLI flag, config key, file, error message and exit code, including those that appear only in a table or an example. Those are the items most often missed: an otherwise complete change has failed on exactly that, and a checklist item would have caught it.

2. **Get the exact diff and its context.**
   - Local branch: `git merge-base HEAD origin/main` for the base, then `git diff --stat BASE...HEAD` and `git diff BASE...HEAD -- path` file by file.
   - Uncommitted work: `git status --short`, `git diff` and `git diff --cached`.
   - Pull request: `gh pr view N --json title,body,baseRefName,headRefName,files` and `gh pr diff N`.
   Read every changed hunk, and read the whole function or block around each one ([read src/app.py 120-180]); a hunk on its own hides the conditions around it.

3. **Check every checklist item mechanically.** Use a probe, an import or a search, not an impression:
   - `python3 -c "import mylib; print([n for n in ('Client', 'RetryPolicy', 'Timeout') if not hasattr(mylib, n)])"` (an empty list means every name is exported)
   - `node -e "console.log(Object.keys(require('./dist/index.js')))"`
   - `rg -n 'sys.exit\((2|3)\)' src` to find where documented exit codes are produced
   Mark each item met, not met, or could not verify.

4. **Run the checks yourself and read the counts.** Use the commands CI runs (`rg -n 'run:' .github/workflows/*.yml`): tests, type checker, linter, build. A report that says "all tests pass" is a claim, not evidence. For work done by another agent, check the tree, not the report: the diff exists, the files were written, the processes it says it stopped are gone (a worker once reported a duplicate process stopped while it was still running).

5. **Look for defects in this order:**
   1. Requirements missed or only partly met.
   2. Logic: off-by-one, wrong comparison or operator, inverted condition, wrong variable, unhandled empty, zero, None or null, integer versus float, units, time zones, encodings.
   3. Error paths: swallowed exceptions, resources not closed, partial writes left behind, retries without a limit.
   4. Changes for existing callers: signatures, defaults, return types, removed exports. Find every call site with `rg -n -w 'function_name' .`.
   5. State and concurrency: shared mutable state, races, ordering assumptions.
   6. Security: shell, SQL or path injection, secrets in code or logs, unsafe deserialisation, overly broad permissions.
   7. Tests: do the new tests fail without the change, and do they assert behaviour from an independent source rather than echo the implementation (the tellico-testing skill covers both)?
   8. Leftovers: debug prints, scratch files, commented-out code, unrelated edits. `git diff --stat` shows files outside the scope; `rg -n 'DEBUG|console\.log|breakpoint\(\)|print\(' $(git diff --name-only BASE...HEAD)` finds stray output.

6. **Prove each finding before reporting it.** Show it: an input that produces the wrong result, a probe command and its output, or the spec line the code contradicts. If you cannot demonstrate a suspected problem, report it as a question with your reasoning, not as a bug.

7. **Leave out style nits** (formatting, naming taste, import order), unless the user asked for them, they hide a real bug, or they break an explicit rule in the repository's instructions.

8. **Report in this shape**, most severe first, within about 300 words unless asked for more:
   ```
   1. src/pager.py:41 - bug: page_count drops the last partial page; 41 items at 20 per page give 2 pages, not 3.
      Evidence: python3 -c "from pager import page_count; print(page_count(41, 20))" prints 2.
      Fix: use ceiling division, (n + size - 1) // size.
   2. mylib/__init__.py:1 - missing: RetryPolicy and Timeout are named in the README's API table but not exported.
   Checklist: 11 met, 1 not met (item 2), 1 unverified (Windows paths; no Windows here).
   Checks run: python3 -m pytest -q -> 48 passed, 1 failed.
   ```
   If you found nothing, say so and list what you checked.

9. **Reviewing your own change before handing it back:** run the same steps on your own `git diff`, with extra attention to scope (only the files you meant to touch), leftover debug output and scratch files, and every item on the requirement checklist.

10. **When you receive review comments:** check each one against the code before changing anything. If a comment is wrong, say why with evidence. Apply valid ones one at a time and rerun the relevant checks after each.
