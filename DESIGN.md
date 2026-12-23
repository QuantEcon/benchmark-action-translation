# model-eval — design

Status 2026-12-22: built to this design and tested offline, including end to end through the
engine against a fake API; no billed run yet. Where the engine had moved on since 2026-10-20, or
the build had to settle something the design left open, the build follows the engine and says so
in [Deviations from the 2026-10-20 design](#deviations-from-the-2026-10-20-design), at the end.

The design came out of the 5.5 evaluation work in action-translation:
- PR #395 holds the first, one-off design, which this replaces.
- The critiques of that design are what made this one simple; see Lessons, below.

Keep it lean:
- one command, one scorer, one rules module;
- deterministic gates only, with no LLM judge;
- a standard run costs about $36 (it plans at about $44 against Sonnet 5.6 with the engine's
  prices; see Deviations).

## The command

```
node bin/model-eval.mjs --engine <action-translation checkout> \
     --baseline claude-sonnet-5 --candidate claude-sonnet-5-5 [--also claude-opus-5-5] \
     [--languages ml,fr,zh-cn,fa] [--draws 6] [--root DIR] (--plan | --yes) [--record] \
     [--sweep lecture-python-programming[,…]]
```

- **`--engine`** points at a *built* action-translation checkout whose `translate init` has
  `--report-json`: #395 or later, which also includes the 5.5 request policy from #394. Record its
  git sha, package version, and the SDK version it loads.
- **`--plan`** spends nothing and needs no key. It works from the manifest's byte sizes and prints
  each golden × model with its draws and estimated cost, plus the cost of the optional sweep. The
  cost model is in Cost, below.
- **`--yes`** requires `ANTHROPIC_API_KEY`. It runs these steps:
  1. **Fetch and verify** the goldens (`lib/fetch.mjs`) into `<root>/goldens`.
  2. **Draw.** For each golden × model, run
     `<engine>/tool-test-action-on-github/rate-check.sh --source-dir <root>/goldens/<id>/src
     --fixtures <lecture> --languages <lang> --localize <localize> --model <M> --draws N
     --max-refusals 1000000 --run-dir <root>/runs/<id>/<M>`. Add `--resume` when the run
     directory already exists.
     - Launch the two deciding models of a golden together, so they are drawn in the same window.
     - Run `--also` models only after the deciding pair has finished for every golden.
     - Stop everything at 1.5× the plan, using the reports' `costUSD`.
     - Ctrl-C stops the child runs (exit 130), and a rerun resumes.
     - rate-check exit 1 (a cell FAIL, UNRELIABLE or INCOMPLETE) is a result, not an error.
       Exit 2 stops the whole run.
  3. **Score** every successful draft (`lib/score.py`).
  4. **Apply the rules** (`lib/rules.mjs`).
  5. **Write the report**: `reports/<date>-<candidate>-vs-<baseline>/REPORT.md` and
     `report.json`.
- **`--record`** appends one row per language × model to `history/<lang>.jsonl`, in the format
  `history/README.md` gives.
- **`--sweep`** is optional. Use it for a model generation with new refusal classifiers. It runs
  the candidate × 1 over every lecture of the named source repositories in zh-cn, pinned at their
  `main` sha. A refusal triggers 6 redraws per model on that lecture.
- **`<root>`** defaults to `~/.cache/benchmark-action-translation/<baseline>__<candidate>`. Never put it
  inside the repository.

**Where rate-check puts things.** rate-check already classifies every draw from init's
`--report-json`. Each draw gets these files, so the scorer reads files and never the model:
- `<run>/<lang>/<stem>/<i>/<lecture>`: the draft;
- `<i>.json`: the report, with outcome, failure kind, refusal category, usage and cost;
- `<i>.exit`: the completion marker.

`summary.json` holds the per-cell tally, with Wilson intervals.

## Scoring (`lib/score.py`, python3, stdlib only, run with `python3 -I`)

Every text metric reads **prose**: the text a translator should translate. Build it by stripping
these, all fence-aware:
- the front matter;
- fenced code (``` and ~~~, any info string);
- `$$` and `{math}` blocks;
- directive option lines;
- for languages with `verbatimDirectives: true` (ml), the whole exercise-family regions:
  `{exercise-start}`…`{exercise-end}`, `{solution-start}`…`{solution-end}`, `{exercise}` and
  `{solution}`. The engine restores those to English, so leaving them in makes every draft look
  over-English.

Check the stripper on real drafts before trusting any number from it. The old `align.py` swallowed
gated exercise openers.

**Metrics, per draft:**
- **chrF** (character 6-grams, β = 2), comparing the draft's prose with the gold's prose over the
  whole document. Normalise U+00A0 to a space first; French golds mix the two.
- **Adoption** (post-edited goldens):
  - **Sections.** Split seed, gold and draft into sections on headings outside fences. The parity
    guard means a written draft has the same heading sequence, so sections align by index.
  - **Edit sites.** The word-level `difflib` opcodes between seed prose and gold prose, section by
    section. Drop:
    - whitespace-only edits;
    - edits inside excluded regions;
    - sites our own normalisation introduced (where `editorOnly` and `gold` differ);
    - punctuation-only edits, except where the language treats them as corrections (ml: `-ഉം`
      commas, full stops and colons).
  - **Classifying each site** in the draft's same section, using each fragment with up to 2 tokens
    of its own side's context and shrinking the context when it is not found:
    - **gold-form**: the gold fragment is present and the seed fragment is not;
    - **seed-form**: the reverse;
    - **neither**: otherwise.
  - **adoption = gold-form / all sites.** A deleted paragraph is a miss, never dropped. Report
    seed-form and neither as well. A draft that copies the English scores "neither", so it cannot
    look good.
- **Keep-English** (ml): for each prose paragraph, take Malayalam letters (U+0D00–U+0D7F) over
  Malayalam plus Latin letters, then the mean over paragraphs that have letters. Report the
  draft's value and its absolute difference from the gold's.
- **ml lints**, reported and never gating: run
  `<engine>/experiments/ml-benchmark/scripts/ml_metrics.py --output <draft> --source <en>
  --glossary <engine>/glossary/ml.json --json`. They encode Sonnet 5's error classes.

Output: one JSON object per golden, `{schema: "golden-score/1", sites, drafts: [{path, chrf,
adoption|null, seedForm|null, neither|null, keepEnglishShare|null, keepEnglishDiff|null,
lints|null}]}`.

## Rules (`lib/rules.mjs`, pure, unit-tested)

| Golden kind | Gates on | Reported only |
|---|---|---|
| `hand` | chrF | — |
| `post-edited` | adoption. Also chrF, but only when `seedModel` is neither the baseline nor the candidate (fr: an Opus 4.8 seed, comparing Sonnets) | chrF otherwise, labelled as biased toward the seed's model |
| `edition` | — | chrF, which tracks progression |
| ml, any kind | keep-English difference | lints |

**Each gating metric is a non-inferiority test:**
1. Orient it so that worse is positive.
2. Take the candidate − baseline difference of per-golden means, averaged over goldens.
3. Compute the one-sided 95% upper bound (Welch–Satterthwaite, or a seeded golden-level bootstrap;
   pick one and document it). The build uses Welch–Satterthwaite; see Deviations.

The outcome:
- **PASS** when the bound is below the margin.
- **FAIL** when the point estimate is above it.
- **INCONCLUSIVE** otherwise.

**Margin** = 1 × the pooled within-golden SD of the baseline's drafts in the same run. It is
standardized and provisional; recalibrate it from `history/`, and allow a per-language multiplier
in the manifest.

Under this margin a model that is no worse but writes differently can FAIL a similarity metric.
That error is deliberate and cheap: the edition simply stays on the old model until its editor
reviews a draft. A false PASS is the expensive error.

**Structure, over all languages together.** Structural failures are non-infra failures other than
refusals. Take the Mantel–Haenszel risk difference (candidate − baseline) over goldens; its
one-sided 95% upper bound must be below 6.5 points. Use or copy `lib/stats.mjs` from the engine's
`tool-test-action-on-github/lib/` (`mhRiskDifference`, `fisherExact`, `wilson`).

**Refusals.** Every golden is production content.
- Any candidate refusal makes the language INCONCLUSIVE until 6 more draws per model are made on
  that golden.
- The language FAILs if the candidate refuses again, or if Fisher's p < 0.05 against the baseline.

**Missing data never passes.** The language is INCONCLUSIVE in each of these cases:
- a golden × model has fewer than 2 valid drafts;
- infra failures exceed 10% of its attempts;
- a metric could not be scored;
- a follow-up is still owed.

**The verdict per language:**
- **PASS** when every gating rule and the pooled structure rule pass. The edition follows the new
  default.
- **FAIL** or **INCONCLUSIVE**: the edition pins `claude-model: <baseline>` in its workflows (and
  `init -m <baseline>` for drafts) before `v0` moves, and the evidence goes to its editor.

`--also` arms get the same rules, marked INFO; they never decide.

## Tests (offline, no billed calls)

- **`score.py --self-test`**:
  - chrF on known strings;
  - adoption on a synthetic seed, gold and draft with known sites;
  - keep-English arithmetic;
  - the stripper on an archived ml draft with exercise blocks.
- **`lib/rules.mjs`**:
  - equal arms → PASS;
  - 2 margins worse → FAIL;
  - missing arm → INCONCLUSIVE;
  - a refusal → follow-up owed;
  - bias gating: post-edited chrF gates only when neither model wrote the seed.
- **`model-eval --plan`** on the real manifest exits 0 and lists every golden × model.
- **An end-to-end run against a fake Messages API**: 1 golden per language, 2 draws × 2 models,
  through the real `rate-check.sh` and engine CLI.
  - Preload a fetch stub (`node --import`; the SSE shape is in the engine's
    `src/test-support/fake-anthropic-api.ts`).
  - It writes REPORT.md, and `--record` appends history to a temporary copy.

## Cost (list prices; Sonnet 5 / 5.5 $2 in / $10 out per M tokens, Opus 5.5 $4 / $20, cache reads $0.20)

**Assumptions** (from action-translation PR #395's planner):
- **Output tokens per source byte:** fr 0.566 (measured); zh-cn 0.49, fa 0.68 and ml 0.75
  (estimated).
- **Input:** 0.33 tokens per byte, plus 700.
- **Cached prefix:** ml 15.6K tokens, fr 15.3K, fa 12.5K, zh-cn 10.7K.
- **Opus 5.5:** tokenizer ×1.2, plus 2,000 thinking tokens per draft (unmeasured).

**Estimates:**

| Run | Drafts | Estimate |
|---|---|---|
| Standard: 2 Sonnets × 6 draws × 18 goldens | 216 | **$36** (ml 13.4, fr 10.1, fa 7.0, zh-cn 5.2) |
| 4 / 8 / 12 draws | | $24 / $47 / $70 |
| `--also claude-opus-5-5` | +108 | +$47 |
| `--sweep lecture-python-programming` | | ≈ $3 |
| `--sweep` over all 234 production lectures | | ≈ $50 |

In the worst case every draft hits the 64K output cap, about $149; the run stops at 1.5× its
estimate. Record the actual cost per draft in `history/`, so the next estimate is measured.

## Lessons from the critiques (why it is this simple)

The first, one-off design ran to five stages, two LLM judges, rule arbitration and rare-class
guards: about $268, or $389 with Malayalam. The critics found real flaws in it:
- **Point-estimate arbitration** let a model a full margin worse pass.
- **Paragraph alignment dropped deleted content**, which raised the scores of drafts that omitted
  text.
- **A guard counted events where it should have counted drafts.**
- **Missing data had no edition action.**
- **Exercise regions inflated keep-English.**

What survives:
- **Measure the editor's corrections**, never raw similarity to a page whose seed came from one of
  the compared models.
- **Keep the hand translation as the unbiased anchor.**
- **Section windows instead of paragraph alignment.**
- **Missing data never passes.**
- **Draws of the same model are the baseline**, never the original seed.

## Not covered

- **The section-level sync path and the reviewer.** The release gate's end-to-end harness gives
  them one draw per scenario.
- **Forward resync**, until action-translation #348 lands.
- **Native-speaker judgement.** A PASS lets an edition follow the default; its editor's next
  review is still the final word.
- **fa and zh-cn quality.** They have no human references yet; add them to the manifest when they
  exist.

## Deviations from the 2026-10-20 design

Recorded 2026-12-22, when the build was finished. The build ran against action-translation at
`241fc37`, package 0.34.1, the head of action-translation PR #498, which adds Sonnet 5.6 and
Opus 5.6.

### Cost: the engine's prices and policies, not the design's

`--plan` reads prices from the engine's `dist/model-pricing.js` and request policies from
`dist/models.js`. It does not use the table under Cost, above. Where they differ, the engine is
right:

- **Cache reads** cost $0.10 per M tokens for Sonnet 5.5 and 5.6, not $0.20. Sonnet 5 and the
  Opus models stay at $0.20.
- **The thinking allowance** of 2,000 tokens a draft goes to every model whose
  `requestPolicyFor(model).alwaysThinks` is true, not to Opus 5.5 alone. At `241fc37` those are
  Sonnet 5.6 (adaptive, low), Opus 5.5, Opus 5.6 and Fable (adaptive, medium). The figure is
  still unmeasured, and the plan prints it as UNMEASURED.
- **The tokenizer factor** of ×1.2 is assumed for Opus 5.6 as well as Opus 5.5, and the plan
  prints it as assumed.
- **The worst case** uses `maxTokensFor(model, 'fullDocument')`. That is 128K for a model that
  always thinks, not 64K.
- **An unpriced model** is listed as UNPRICED in the plan, and `--yes` refuses it, because the
  cost stop cannot work without a price. A price counts only if every field the plan reads
  (`in`, `out`, `cacheRead`, `cacheWrite5m`) is a finite, non-negative number. Otherwise the plan
  names the bad field. A renamed field would make every estimate NaN, and a NaN stop never fires.
  `--yes` also refuses a stop that is not a finite, positive amount, and `--max-cost` must be one.
- **Cache writes.** The design priced one cache write per golden × model. rate-check starts a
  cell's draws 6 at a time, and none of a batch finds the cache warm, so the plan prices every
  draw of a cell's first batch as a write: all 6 at the default draws. model-eval passes
  `--parallel` to rate-check from the same constant (`ASSUMPTIONS.parallel`), not leaving it to
  rate-check's default. Follow-ups, the goldens' and the sweep's, and the sweep's first batch
  are priced the same way. The stop is 1.5× the plan, so a low plan is the worse error.

With the design's prices and one write per cell, the planner gives the design's figures. A test
pins them: $35.70 at 6 draws, $24, $47 and $70 at 4, 8 and 12, +$47 for Opus 5.5, and $149
worst case. With the engine's prices at `241fc37` and the first batch writing:

| Run (6 draws) | Plan | Stop (1.5×) | Worst case |
|---|---|---|---|
| Sonnet 5 against Sonnet 5.5 | $41.56 | $62.35 | $149.37 |
| Sonnet 5 against Sonnet 5.6 | $43.72 (ml 16.25, fr 12.97, fa 8.18, zh-cn 6.32) | $65.59 | $218.49 |
| The same, `--also claude-opus-5-6` | $97.92 | $146.88 | $508.33 |

**The stop can overshoot.** It is checked every 15 s, before each launch and while children
run, against reports that exist: a draw in flight counts only once it finishes, and a draw the
stop kills is billed but never counted. The overshoot is at most about one batch of the deciding
pair at its cap price: 12 drafts at up to ~$1.30 (a 128K-token draft at $10 per M), roughly $16.
That figure is for two Sonnets. With `--also` an Opus ($20 per M output) in flight, the overshoot
is larger.

The stop's total can also miss spend:

- **Interrupted draws.** Each Ctrl-C (or SIGTERM, or a closed terminal) can drop up to one batch
  of draws in flight from the total. They are billed but never counted, and a resume draws them
  again, so repeated interruptions add up.
- **Retries.** The total is the sum of the init reports' `costUSD`. The engine's `costUSD`
  prices usage from calls that returned a final message, and leaves out attempts that threw
  before one: retried ones, and a stream cut short. The report's `retries` field counts those
  attempts, but model-eval does not read it, so their cost is not in the total.
- **Reports with no cost.** Counted as $0, a report with no `costUSD` would be missed, so it is
  not counted at all: any such report stops the run (reason `unpriced`, written to the report),
  and a root that already holds one is refused before anything is fetched.

### The non-inferiority bound: Welch–Satterthwaite

The goldens are fixed strata and the draws are replicates within each one.

- **The difference.** For each golden g, take d_g = mean(candidate) − mean(baseline), oriented
  so that worse is positive. Then D = (1/G) Σ d_g.
- **The variance.** Var(D) = (1/G²) Σ_g (s²_c,g / n_c,g + s²_b,g / n_b,g).
- **The degrees of freedom** are Satterthwaite's, taken over all 2G variance terms.
- **The bound** is D + t(0.95, df) · √Var(D).
- **The margin** is the multiplier × the baseline's pooled within-golden SD,
  √(Σ (n_g − 1) s²_g / Σ (n_g − 1)).

A golden-level bootstrap was rejected. ml's chrF gates on one golden, which a bootstrap over
goldens cannot resample. A bootstrap over draws would add a seed and gain nothing over a t bound
at these sizes. The t quantile and the incomplete beta behind it are in `lib/stats.mjs`. They sit
beside the engine's helpers, which are copied unchanged.

### What the rules can decide at the default draws

- **One golden is underpowered.** An exactly equal candidate passes a one-golden metric at 6
  draws about 47% of the time. The bound sits about t(10)·√(2/6) ≈ 1.05 margins above D. It
  also FAILs about 8% of the time, because the point estimate alone decides a FAIL. ml's chrF
  gates only on its hand golden, so at the default ml is likely INCONCLUSIVE, and its edition
  stays on the old model until the editor reviews. Passing ~80% of the time takes 14 draws.
  Metrics with 5–6 goldens pass ~99%.
  - `--plan` prints this power for each gating metric and flags any below 80%.
  - The rule is unchanged. An ml-only top-up is the remedy: rerun with `--languages ml
    --draws 14` in the same root. It plans at $34.41 for ml against $16.25 at 6 draws, and it
    writes its own report directory.
- **A false PASS is possible, and its rate is known.** The bound treats the margin as known,
  but the margin is estimated from the same run's baseline drafts, and that sampling error is
  not in the bound. A candidate exactly one margin worse therefore PASSes more often than the
  nominal 5%. Simulated (20,000 runs each, normal scores, margin estimated from the data), it
  PASSes about 7.1% of the time at 6 goldens × 6 draws, 3.9% at 1 × 6 and 5.0% at 1 × 14. An
  equal candidate at 1 × 6 PASSes 45%, FAILs 8% and is INCONCLUSIVE 47% of the time. This is a
  known property, not corrected: widening the bound for the margin's error would cost power
  where power is already short, on ml.
- **Structure: the bound is monotone.** The estimate is the Mantel–Haenszel risk difference,
  and the bound is the larger of its one-sided bound and Newcombe's hybrid score bound on the
  pooled counts. MH's Wald variance is too tight at low counts, and zero with no failures. Alone
  it let a run with failures bound below a clean run of its size: ml alone at 36 v 36 was
  INCONCLUSIVE clean but PASSed with one failure in each arm, and 3/108 against 0/108 PASSed at
  5.4 points, where Newcombe gives 6.75.
  - With no failure in either arm, Newcombe's bound is the candidate's one-sided Wilson bound,
    and it grows with the candidate's failures. A test pins that.
  - A clean run needs 39 candidate drafts to PASS.
  - The standard run has 108, which bounds a clean run at 2.4 points.
  - A single-language run at 6 draws has 36 drafts (ml) or 18 (zh-cn, fa). It can PASS
    structure only when the baseline fails clearly more often than the candidate. A clean run,
    or one where both fail alike, is INCONCLUSIVE. `--plan` says so.
  - Newcombe works on counts pooled over every golden, so failures that both arms share widen
    the bound too: on 18 goldens × 6 draws with equal arms, one golden that both fail 6 of 6
    still PASSes (5.5 points), two such goldens read INCONCLUSIVE (7.2). Structure is pooled,
    so that INCONCLUSIVE reaches every language. This errs toward INCONCLUSIVE, as missing data
    does. A stratified score interval (Miettinen–Nurminen) would avoid it; it is not built.

### Rules the design left open

- **"Refuses again"** means 2 or more candidate refusals on one golden, counting all its draws,
  follow-ups included. The pooled test is Fisher's exact test, one-sided (candidate worse), over
  the language's goldens, on refusals out of valid draws.
  - A follow-up brings both models to `--draws` + 6 on that golden, and counts toward the cost
    stop.
  - `--also` arms owe no follow-up.
- **Fewer than 2 valid drafts.** A golden with a gating metric needs 2 scored drafts, because
  the metric needs a spread. A golden with no gating metric (an edition page) needs 2 valid
  draws, as written, and leaves its failures to the structure rule.
- **More missing data never passes.** Each of these is INCONCLUSIVE:
  - a summary not classified from init's `--report-json`;
  - a draw planned but never finished;
  - a successful draft that was not scored;
  - arms drawn by different engine builds or SDK versions, which a resume after an engine
    rebuild would produce;
  - a sweep lecture with no valid candidate draw.
- **The sweep rule.**
  - The sweep's refusals form their own "sweep refusals" rule in zh-cn's verdict, with the same
    tests as the goldens' rule. It FAILs on a repeat refusal on one lecture, or on the pooled
    Fisher test.
  - It is INCONCLUSIVE while a follow-up of 6 draws per model is owed.
  - `--sweep` therefore requires zh-cn in `--languages`.
  - Lectures come from `_toc.yml` at `main`. Lectures in subdirectories are skipped and listed
    in the report.
  - A bare repository name means `QuantEcon/<name>`.

### The command

- **New flags:**
  - `--max-cost` overrides the 1.5× stop.
  - `--out` says where `reports/` and `history/` go (the end-to-end test points it at a
    temporary copy).
  - `--manifest` names a manifest other than `goldens/manifest.yml`.
  - `MODEL_EVAL_POLL_MS` sets how often the cost is checked; the default is 15 s.
- **The margin multiplier** is an optional `marginMultiplier` on a language in the manifest,
  defaulting to 1. It is validated, and the power line reflects it.
- **Drawing.** Goldens are drawn one at a time. Within a golden, the deciding pair runs together,
  each rate-check passed `--parallel 6`. A rerun resumes, and `--draws` is raised to a run
  directory's earlier draw count, so a resume never asks rate-check to shrink.
- **More draws than `--draws`.** The rules read every draw a cell holds. A cell past `--draws`
  where the candidate refused is reported as a follow-up. Without a refusal, the extra draws come
  from an earlier, larger run in the same root, and the report names them apart
  (`run.extraDraws`).
- **The cost stop** sums `costUSD` over this run's own golden × model and sweep directories,
  earlier runs' draws in them included. Spend on other languages in the same root does not count.
  A draw in flight counts only once it finishes (see Cost, above, for the overshoot and for
  reports with no cost). The stop SIGTERMs the rate-checks, which stop their CLIs and leave those
  draws unfinished. SIGINT, SIGTERM and SIGHUP to model-eval are passed on the same way, since
  the rate-checks are detached.
- **No rate-check is left running.** A launch that throws (for example, the log file cannot be
  opened) stops its batch: the jobs already started are SIGTERMed and waited for, and the run
  stops with an error. When model-eval exits for any reason, an uncaught error included, it
  SIGTERMs every rate-check still running.
- **A cell over the infra limit.** A cell whose infra failures exceed 10% of its attempts is
  missing data, and a plain rerun reads the same cell again. rate-check's `--redraw-infra` does
  not help, because the replaced attempts stay in the share, so model-eval has no redraw path.
  The remedy is manual: move `<root>/runs/<golden>/<model>` out of the root and rerun the same
  command, ideally at a quieter time. model-eval draws that cell afresh. It is billed again, and
  the moved run's spend no longer counts toward the stop.
- **Exit codes and what is written:**
  - **0:** every language PASS.
  - **1:** any FAIL or INCONCLUSIVE, or the cost stop (a report with no cost included). Each
    writes a report.
  - **2:** a usage or setup error, a rate-check exit 2, or a rate-check that could not be
    started. No report.
  - **130:** Ctrl-C, which is forwarded to the detached rate-checks. No report; rerun to resume.
- **The report directory** is `reports/<date>-<candidate>-vs-<baseline>/`. A run over only some
  of the manifest's languages appends them (`…-ml`), so a top-up does not overwrite the full
  run's report.
- **No local path in a report.** Reports are committed to a public repository. The written
  report names the run's root as `<root>` and the home directory as `~`. An engine checkout
  outside both is `<engine>`, and its commit identifies it. Arms' run directories are relative to
  the root. Only whole path segments are replaced, so `/a/root2` is not taken for the root
  `/a/root`.
- **The Why column** of REPORT.md's verdict table says when a language has no quality gate.
  That is by design for zh-cn and fa, whose goldens are edition pages: their chrF is reported
  for progression only, and refusals and structure decide.
- **`--record`:**
  - It does not record a run that stopped early: at its cost limit, or on a report with no cost.
  - Recording the same report again appends fresh rows that carry `corrects`, naming the rows
    they replace.
  - Rows also carry `generatedAt`, the run's `baseline`, `drawsPerGolden`, `goldens`, `valid`,
    `infra`, and the measured cost, output and thinking tokens. `history/README.md` lists the
    fields.

### Scoring

- **`score.py`'s output** also carries:
  - `model`, `draw` and `errors` on each draft;
  - `sitesDropped` and `sectionsAligned`;
  - the gold's own `keepEnglishShare`.
- **ml lints** are summarised as the `fail` and `warn` lists, counts per lint, `lintTotal`,
  `headingsIdentical` and `commaSpliceRate`. `lintTotal` is reported, never gating.
- **Display math** opens only on a line that starts with `$$`, and an odd count of `$$` closes
  it. A one-line `$$…$$` is dropped alone, and a mid-line `$$` in prose opens nothing. Counting
  `$$` anywhere let one such prose line drop the rest of the document. No golden has one.
- **The stripper** also drops raw HTML `script`, `pre`, `style` and `textarea` blocks, `(label)=`
  targets, `+++` and `%` lines. It keeps the bodies of prose directives such as `{note}`, and
  keeps headings for chrF, but not for keep-English.
  - Checked on the real goldens: no code reaches prose in any of the 52 files.
  - The archived ml drafts score 14–18% gold-form.
  - The two archived drafts that are byte-equal to their seeds score 0.
- **Section windows.** Where the seed and the gold have different section counts, adoption falls
  back to one whole-document window.
- **The ml punctuation exception** covers full stops, colons, and a comma after ഉം (and the
  ു + ം spelling).

### Known limits of the metrics

- **Adoption's context fallback.** A site is looked up with up to 2 tokens of context, then 1,
  then 0. At 0 a short fragment can match anywhere in the section, so a draft that keeps the
  headings and little else can still score some gold-form sites. A draft that drops its prose
  loses on chrF and on the structure rule, but adoption alone does not catch it.
- **The sweep's Fisher test compares unlike populations.** The candidate's count covers its one
  draw on every lecture plus the follow-ups, and the baseline's only the follow-up lectures,
  which were chosen because the candidate refused there. The repeat-refusal rule carries the
  weight; read the sweep's pooled p as a rough guide only.
