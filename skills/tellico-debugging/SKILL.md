---
name: tellico-debugging
description: "Load when something fails or behaves wrongly and the cause is not clear after one look (a failing or flaky test, a traceback, wrong output, a crash, a hang, a regression), before you change code to fix it."
---

# Debugging

The goal is a fix you can prove, found by measurement rather than by guessing. Work through the steps in order. Most wrong fixes come from skipping step 1.

1. **Get a red-capable command before forming any theory.** One command that shows the exact symptom that was reported, run once so you have seen it fail. It should be:
   - red now and able to turn green: it exits non-zero, or prints a line you can grep for, when the bug is present;
   - deterministic: if the failure could involve timing, concurrency, the network, randomness or shared state, run it three times and get the same result (if not, go to step 10 first); a syntax or import error needs no such check;
   - fast: under about 30 seconds. Narrow it with a filter such as `python3 -m pytest tests/test_x.py::test_case -x -q`, `cargo test case_name`, `go test -run 'TestCase$' -count=1 ./pkg/` or `node_modules/.bin/vitest run src/x.test.ts -t "case"`;
   - runnable without a person: no interactive prompt, no manual clicking.

   Ways to build one, roughly in order of preference: an existing failing test; a new minimal test; a `python3 -c` or `node -e` probe that calls the function directly; `curl -sS` against a locally started server; a CLI run compared with expected output (`./tool input.txt | diff - expected.txt`); a headless browser script (load the tellico-frontend skill); replaying input captured from a log. If you cannot reproduce the symptom, say so and report what you tried. Do not ship a patch built on a theory you never saw fail.

2. **Read the whole error, starting from the first one.** In build and test output the first error is usually the cause and later ones are fallout. In a traceback, find the deepest frame inside the project's own code. For long output: [shell: python3 -m pytest tests/test_parser.py -x -q 2>&1 | tail -n 40], or for a log [shell: rg -n -m 5 'Error|error:|FAIL|panic' build.log] and then a window around the first hit with `sed -n '120,170p' build.log`.

3. **Minimise.** Shrink the input and the code path until every remaining piece is needed for the failure. Drop arguments, cut a data file in half (`head -n 500 big.csv > small.csv`) and keep whichever half still fails, remove unrelated setup. A five-line repro makes the cause visible; a five-hundred-line one hides it.

4. **Before your second fix attempt, or the first when the cause is still unclear after reading the error, write three to five ranked, falsifiable hypotheses.** Each names a cause and a cheap check that would refute it: "If the cache key ignores the locale, then two calls with different locales return the same result." Rank by likelihood and by how cheap the check is, and test the top one first. Change one variable at a time, rerun the red command, and note the result. When a check refutes a hypothesis, drop it; do not reshape it to fit.

5. **Compare with something that works.** If a similar input, an older commit, another machine or another configuration succeeds, list every difference between the working and the failing run (inputs, environment variables, versions, config, call path), however small, and test them one by one. Check that the code you are reading is the code that runs: [shell: python3 -c "import pkg; print(pkg.__file__, getattr(pkg, '__version__', '?'))"], `which tool`, `node -p "require.resolve('pkg')"`.

6. **Trace the bad value back to where it is produced.** When it surfaces deep in a stack, follow the call chain upwards ([grep: pattern "parse_header\(" path src], or `rg -n 'parse_header\(' src`) and fix it at the source. A guard at the crash site hides the bug from every other caller.

7. **Compute, don't deliberate.** When the open question is a value (an offset, a checksum, a bit mask, a unit conversion, an index after reordering), run it instead of working it out in your reasoning: [shell: python3 -c "print(int.from_bytes(bytes.fromhex('00ff10'), 'little'))"]. In failed runs, hand derivation of values took more than half of the model time and still produced wrong answers. If you notice yourself re-deriving the same fact twice, stop and write a probe script.

8. **Instrument with tagged prints, then remove them.** When you need runtime values, add prints that carry one unique tag, for example `print("[DEBUG-7f3a]", key, len(rows), file=sys.stderr)` or `console.error("[DEBUG-7f3a]", state)`. Print the values that decide between your hypotheses, not everything. Before finishing, remove them and prove it: `rg -n 'DEBUG-7f3a' .` must print nothing. Keep probe scripts in `/tmp/opencode/$OPENCODE_SESSION_ID`, not the repository, and delete any (`_dbg.py` and the like) you put elsewhere; they have been left behind in finished work before.

9. **Bisect regressions.** If it worked at some earlier commit, let git find the change. Run the bisect in a separate worktree so the user's checkout and uncommitted work stay untouched. Run it as one shell call, with a `timeout` that covers every step:
   ```
   W=/tmp/opencode/$OPENCODE_SESSION_ID/bisect-wt
   git worktree add --detach $W HEAD
   git -C $W bisect start <bad-commit> <good-commit>
   git -C $W bisect run sh -c 'PYTHONDONTWRITEBYTECODE=1 python3 -m pytest -x -q tests/test_x.py::test_case'
   git -C $W log -1 --oneline refs/bisect/bad
   git -C $W bisect reset
   git worktree remove $W
   ```
   The script's exit code decides: 0 is good, 125 means skip (this commit cannot be built or tested), any other code from 1 to 127 is bad. Make the script rebuild whatever it tests. Stale artifacts give wrong answers: in a quick check, stale `__pycache__` files made bisect name a commit two too late, and setting `PYTHONDONTWRITEBYTECODE=1` (or deleting `__pycache__`) fixed it. You can also bisect data or configuration by hand: halve the input or the set of options and keep the half that still fails.

10. **Flaky failures and races: count them first.** Run the repro many times and count outcomes: [shell, timeout 600000: for i in $(seq 20); do python3 -m pytest -x -q tests/test_x.py >/dev/null 2>&1 && echo pass || echo FAIL; done | sort | uniq -c]. Most flakiness comes from a fixed `sleep` racing a server, a file or a job, from test order, or from shared ports, temp files, time or random seeds. Replace a sleep with a wait for the actual condition, bounded by a deadline: in test code, poll the predicate until it holds or a `time.monotonic()` deadline passes, then fail with a message naming what was awaited. The tellico-testing skill (step 8) lists the remaining causes and how to isolate an order-dependent test.

11. **Hangs: bound them and look at where they are stuck.** Always wrap the repro in `timeout`. For Python, `timeout -s ABRT 30 python3 -X faulthandler script.py` prints every thread's stack when the timeout fires. For a running native process, `gdb -p PID -batch -ex 'thread apply all bt'` (if gdb is installed and ptrace is permitted).

12. **Fix the confirmed cause, then prove it.** Make the smallest change that addresses it. Rerun the red command; it must now pass. Then run the surrounding tests to catch collateral damage. Where the project has tests, keep the repro as a regression test and check it fails with the fix reverted (the tellico-testing skill describes that check).

13. **After three failed fixes, stop patching.** If three attempts in a row have not turned the command green, the shared assumption under them is probably wrong: wrong file, wrong process, stale build, a different installed version, a misread spec. Re-read the evidence from the top and re-plan, or report what you know with the evidence, rather than trying a fourth variation.

## Report

State the symptom, the root cause and the command output that confirmed it, the fix, and the commands that now pass (with their result lines). Name anything you could not reproduce or verify.
