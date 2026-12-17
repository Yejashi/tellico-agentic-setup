# Harness evaluation, December 2026

Graded tasks from the eval suite (`frontier-tellico/evals`): the 15 original
tasks plus 8 held-out tasks written for this round (TypeScript refactor, POSIX
shell tool, a wrong provided test, spec names hidden in tables, a standard to
look up, a data-analysis trap, a long-running job, a regression in an unfamiliar
repository with git history). The held-out tasks were written after the prompts,
from failure modes rather than from the original tasks, so they are not
contaminated by the worked examples.

"Old" is the installed setup as of 2026-12-14 (prompts/build.md etc.); "new" is
branch `harness-context` from a staged install (shared `prompts/core.md`, role
tails, skills, guard plugins, isolation, Magic Context 0.49.143). Runs that died
of infrastructure (gateway unreachable during the night of 2026-12-15/16) are
excluded and were rerun.

| Setup | runs | pass | hard-task pass | held-out pass | median wall |
|---|---:|---:|---:|---:|---:|
| old build-tellico | 46 | 38 (83%) | 10/16 | 14/16 | 288 s |
| new build-tellico, lean | 69 | 66 (96%) | 21/24 | 24/24 | 264 s |
| new build-tellico, full | 23 | 21 (91%) | 6/8 | 8/8 | 354 s |
| old orchestrate-tellico | 23 | 19 (83%) | 6/8 | 7/8 | 296 s |
| new orchestrate-tellico, lean | 32 | 25 (78%) | 6/13 | 8/8 | 318 s |

- build-tellico, old vs new lean: 83% to 96% (Fisher exact p = 0.026). Fixed:
  hard-calendar (0/2 to 3/3: no more rewriting tests to fit its own code),
  hard-long-horizon-refactor (0/2 to 2/3: spec-table exports), held-shell-tool
  and held-long-running. Still unsolved: hard-cube-orientation (1/3), where the
  model derives a published convention by hand instead of looking it up.
- The full prompt set (about +11.8k tokens of always-on extended guidance) did
  not beat lean and was slower; lean stays the default.
- orchestrate-tellico did not improve. It now almost never delegates (which
  removed the old harness's worst case, two workers cancelled at the timeout,
  score 0), so it behaves like build-tellico plus a ~1.5k-token role tail, and
  scored slightly worse on hard tasks. The one review delegation that happened
  handed the reviewer the lead's own reading of the spec; the role tails were
  tightened for that (8956c50) but that revision has only 9 orchestrate runs.
  Use build-tellico by default.
- Token cost: the new first request is about 13.7k tokens (lean, no Magic
  Context) against about 13.5k before, because the device's personal skills and
  Code Mode tools (about 4.3k) were removed while about 11k of guidance was
  added. 96% of input tokens were prefix-cache hits in both setups.
- One sample per task per repeat, temperature as configured; treat
  single-task differences as noise.
