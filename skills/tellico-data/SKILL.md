---
name: tellico-data
description: "Load when analysing, cleaning or transforming data files (CSV, JSON, Parquet, logs, SQLite) to answer questions, compute statistics or make plots."
---

# Data analysis

Every number you report should come from code you ran, on data you inspected first, by a method you can state in one sentence.

1. **Inspect before computing.** Look at the raw file, then at what the loader made of it:
   - raw: `ls -lh data.csv`, `wc -l data.csv`, `head -n 5 data.csv`, `file data.csv` (encoding, line endings);
   - loaded: shape, column types, null counts, duplicates in the key, ranges of numbers and dates.
   ```
   import pandas as pd
   df = pd.read_csv("data.csv")
   print(df.shape)
   print(df.dtypes)
   print(df.isna().sum())
   print(df.head())
   print(df.describe(include="all").T)
   print("duplicate ids:", df["id"].duplicated().sum())
   ```
   Do not assume the header row, delimiter, decimal separator, units, or that ids are unique: check each. A numeric column loaded as text (dtype `object` or `str`) usually means stray values such as "n/a" or "1,234"; find them before converting.

2. **Use the right tool.** pandas for data that fits comfortably in memory; DuckDB for large files or SQL straight on files (`duckdb.sql("select region, count(*), avg(amount) from 'sales.csv' group by 1 order by 2 desc").df()`); the sqlite3 command line for databases, opened read-only (`sqlite3 -readonly app.db '.tables' '.schema orders'`). Check what is installed first (`python3 -c "import pandas, duckdb"`, or the project's virtualenv); the standard library's csv, sqlite3 and statistics modules cover many tasks. If a package is missing and needed, a throwaway environment downloads it without touching the system Python: `uv run --no-project --with pandas --with duckdb python analysis.py`. Never install into the system Python, and name any download in your report.

3. **Compute every reported figure in code.** No mental arithmetic, no reading numbers off a printout and adding them up, no estimates presented as results. Put the analysis in a script file so it can be rerun (in `/tmp/opencode/$OPENCODE_SESSION_ID/`, or in the repository if the user wants it kept), print each result with a label, and quote figures exactly as printed. In failed runs, hand calculation took more than half of the model's time and still produced wrong values.

4. **State the cleaning rules and count their effect.** Apply rules exactly as the task states them, in the stated order. For each rule, print how many rows it removed or changed (`before = len(df); df = df[df.amount >= 0]; print("negative amounts dropped:", before - len(df))`). Never modify the raw file; write cleaned data to a new one.

5. **Check joins and groupings.** Print row counts before and after every merge, and let pandas enforce the expected relationship: `orders.merge(customers, on="customer_id", how="left", validate="many_to_one")`. Cross-check totals two ways: the sum over groups should equal the overall total.

6. **Statistics traps to rule out before concluding:**
   - Simpson's paradox: an overall trend can reverse inside every subgroup. Break the result down by the main segments before drawing a conclusion.
   - Sample ratio mismatch: in an A/B test, check the group sizes against the intended split before looking at any effect. With a 50/50 split, a chi-square test with one degree of freedom:
     ```
     import math
     a, b = 50421, 49127
     e = (a + b) / 2
     chi2 = (a - e) ** 2 / e + (b - e) ** 2 / e
     print(chi2, math.erfc(math.sqrt(chi2 / 2)))   # 16.82, p = 4.1e-05: the split is broken
     ```
     A tiny p-value (for example below 0.001) means the assignment is broken and the effect estimate is not trustworthy.
   - Denominators: a rate must be over the right population; check what is counted in each.
   - Skew: report medians or percentiles alongside means for skewed data such as latency or income.
   - Missing values: pandas aggregations skip NaN silently; report how many values each figure rests on.
   - Time: time zones, DST, partial first and last periods, which week definition a grouping uses.
   - Many comparisons, small samples and effect size versus significance: give the sample size and an interval, not only a p-value.
   - Correlation is not causation; selection and survivorship bias in how the rows were collected.
   - Conflicting sources: prefer the most recent authoritative figure, say which one you used and that an older one was superseded.
   - Rounding: keep full precision through the computation and round only for display.

7. **Plots go to files, and their numbers go in the text.**
   ```
   import matplotlib
   matplotlib.use("Agg")
   import matplotlib.pyplot as plt
   fig, ax = plt.subplots(figsize=(8, 4.5))
   ax.plot(daily.index, daily["orders"], label="orders per day")
   ax.set_xlabel("date"); ax.set_ylabel("orders"); ax.set_title("Orders per day"); ax.legend()
   fig.savefig("out/orders_per_day.png", dpi=150, bbox_inches="tight")
   ```
   Label both axes with units. Print the values behind every plot, and look at the image with the read tool if image input works here.

8. **Large data.** Read only the columns you need (`usecols=`), in chunks (`chunksize=`), or let DuckDB scan the file; check `free -g` before loading something big. Anything that runs for minutes falls under the tellico-long-jobs skill.

9. **Validate the answer.** Spot-check a few computed values against the raw file (`rg -n '^1042,' data.csv`), recompute one key figure by a second method, and make sure every number in your answer appears in your script's output.

10. **Report:** the answer first; then the key figures with the exact method (filters, groupings, the rows each rule dropped), the caveats, and the path of the script that reproduces everything.
