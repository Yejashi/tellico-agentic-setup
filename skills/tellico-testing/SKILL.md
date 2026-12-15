---
name: tellico-testing
description: "Load when writing or fixing tests (tests for new code, a regression test for a bug, choosing expected values) or when dealing with a flaky, slow or failing test suite."
---

# Writing tests that catch bugs

A test is only as good as its expected values and its ability to fail. Work through these in order.

1. **Expected values come from an oracle, never from your implementation.** Acceptable sources, best first:
   - the task text, spec or issue (copy its examples verbatim);
   - authoritative published data: an official dataset or API, a standard or RFC, a reference implementation's source or test vectors, found with websearch and webfetch (the tellico-research skill has the recipe);
   - a second, independent method you have validated separately: a brute-force version, or a standard-library function used only inside the test where the task allows it;
   - worked examples in the library's or standard's own docs.

   Never paste what your code prints into an assertion. When a test and the code disagree, the code is not automatically right. Before changing an expected value, find an independent source for the new value and cite it in a comment. In one past run, expected values written from memory were later changed to match the code's own output, and the bug shipped with passing tests; the published reference data would have caught it.

2. **Watch the new test fail first, for the right reason.** A test for a bug or for unbuilt behaviour must fail before the change, with an assertion about the behaviour, not with an ImportError, a typo or a missing fixture. A test that passes immediately proves nothing about your change. Run just that test: `python3 -m pytest tests/test_x.py::test_name -x -q`, `python3 -m unittest tests.test_x.TestY.test_z`, `node_modules/.bin/vitest run src/x.test.ts -t "name"`, `node_modules/.bin/jest src/x.test.ts -t "name"`, `node --test test/x.test.js`, `cargo test name`, `go test -run 'TestName$' -count=1 ./pkg/` (`-count=1` bypasses Go's test cache).

3. **Do the regression revert check.** After the fix passes, prove the test guards it: reverse only your fix, run the test (it must fail), restore the fix, run again (it must pass). Never touch the user's own uncommitted changes, and never use `git stash`, which takes them too.
   - If `git status --short` showed the file clean before you started, a patch of it is your fix alone (run as one shell call):
     ```
     P=/tmp/opencode/$OPENCODE_SESSION_ID/fix.patch; mkdir -p $(dirname $P)
     git diff -- src/module.py > $P
     git apply -R $P && python3 -m pytest -x -q tests/test_module.py::test_bug   # expect FAIL
     git apply $P && python3 -m pytest -x -q tests/test_module.py::test_bug      # expect pass
     ```
   - If the file already had changes, undo your fix with the edit tool (swap oldString and newString), run the test, then make the edit again.
   Finish with `git diff --stat` showing what it showed before the check. If the test still passes with the fix reversed, it does not test the bug; rewrite it.

4. **Use table-driven tests built from the oracle data.** Put cases in a table (`pytest.mark.parametrize`, Go subtests with `t.Run`, `test.each` in Jest or Vitest), one source comment per block, each case named so a failure points at it. Cover the boundaries the domain has: empty, one and many; zero and negative; first and last; duplicates; month ends, leap years, time zones and DST changes; non-ASCII text; the largest allowed size; and every error path the spec names, asserting the exact message or exit code it names.

5. **Avoid these anti-patterns:**
   - Tautology: computing the expected value with the same formula as the code (`assert add(a, b) == a + b`).
   - Snapshotting your own output and calling it the expected result.
   - Implementation coupling: asserting private helpers, call counts or internal structure. Test public behaviour so a refactor does not break the test.
   - Over-mocking and mock drift: mocks that do not behave like the real dependency. Mock only at boundaries (network, clock, randomness, filesystem), prefer simple fakes, and check the mock's signature against the real one.
   - Assertion-free tests, or tests that only check "no exception" or `is not None`.
   - Weakening a test to make it pass (a looser tolerance, a deleted case, a new skip or xfail) without the user agreeing. Report the failure instead.
   - Writing every test first and then all the code. Work in thin slices: one test, then the code that makes it pass.
   - Dependence on test order, shared global state, the real clock, the current date or the network. Inject a clock and seed randomness.

6. **Match the project's existing setup.** Find the runner and the conventions before writing: [shell: ls tests test spec __tests__ 2>/dev/null], [shell: rg -n 'pytest|vitest|jest|"test"' package.json pyproject.toml setup.cfg tox.ini Makefile 2>/dev/null], and the CI file (`.github/workflows/*.yml`) to see the commands that really run. Copy the style of a neighbouring test file: fixtures, naming, assertion helpers, file placement. Do not add a test framework or dependency without asking. If the repository's instructions forbid new tests or assign checks to someone else, follow them.

7. **Keep the code under test importable.** No heavy computation or code that can raise at import time. In one past run a module built lookup tables at import time; one bug in them made the import raise, so every test that imported the module failed to collect and none of the task's tests ran. Build such tables lazily or inside functions, and keep a working intermediate state while you iterate.

8. **Fix flaky tests at the cause.** Measure first: run the test 20 to 50 times and count failures (`for i in $(seq 30); do python3 -m pytest -x -q tests/test_x.py::test_y >/dev/null 2>&1 && echo pass || echo FAIL; done | sort | uniq -c`). Then look for:
   - a fixed sleep racing something: wait for the condition with a deadline instead;
   - order dependence: run the test alone, then with the tests before it, and halve that set until the polluter is found;
   - shared ports and temp paths: use port 0 and the framework's temp directory (`tmp_path`, `t.TempDir()`);
   - time and zone: run under `TZ=UTC` and under a far-off zone such as `TZ=Pacific/Kiritimati` to expose assumptions;
   - randomness: fix the seed and print it on failure;
   - floating point: compare with an explicit tolerance (`math.isclose(a, b, rel_tol=1e-9)`, `pytest.approx`).
   Retries and longer sleeps alone hide the bug; if you cannot find the cause, say so.

9. **For large input spaces, compare against a reference.** Generate many inputs with a fixed seed and compare the real implementation with a slow brute-force one:
   ```
   import random
   rng = random.Random(1234)
   for _ in range(2000):
       xs = [rng.randint(-50, 50) for _ in range(rng.randint(0, 12))]
       assert fast_max_subarray(xs) == brute_max_subarray(xs), xs
   ```
   Use `hypothesis` only if the project already depends on it.

10. **Finish with the project's own full test command, once, on the final tree.** Report the counts exactly as printed (passed, failed, skipped, errors), name any test you could not run and why, and do not describe a skipped or deselected test as passing.
