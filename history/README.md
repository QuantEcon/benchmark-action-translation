# History

One file per language, `<lang>.jsonl`. Each line is one model's result in one evaluation, as
`model-eval --record` writes it. Together the lines show how each model has done in each language
over time.

Fields of a line:
- **What ran:** `date`, `generatedAt`, `engineVersion`, `engineSha`, `sdkVersion`, `model`.
- **Its role:** `role` (`baseline`, `candidate` or `also`) and the run's `baseline`.
- **Outcomes:** `draws` (all of the language's draws, follow-ups included), `drawsPerGolden`
  (the run's `--draws`), `goldens`, `valid`, `ok`, `structuralFailures`, `refusals`, `infra`.
- **Scores:** `metrics` (`{ name: { mean, sd, n } }`, over the language's successful drafts).
- **The verdict:** `verdictVsBaseline`: `null` for the baseline; for an `also` model, the
  outcome it would have had (it never decides).
- **Cost, measured:** `costUSD`, `meanCostPerDraftUSD`, `meanOutputTokens`,
  `meanThinkingTokens`, from init's reports. The next plan's estimates should come from these.
- **Where it came from:** `report`, the path under `reports/`.

Lines are appended, never edited. A correction is a new line that says what it corrects:
recording the same report again writes fresh rows that carry
`corrects: { report, model, generatedAt }`, naming the row each replaces. A run that stopped at
its cost limit is not recorded.
