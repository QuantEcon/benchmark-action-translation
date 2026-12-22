/**
 * rules.mjs — model-eval's verdicts, as pure functions of the scored arms. No I/O.
 *
 * An *arm* is one golden × one model: what rate-check's summary.json says about that cell and
 * what score.py says about each of its successful drafts (lib/run.mjs builds it):
 *
 *   { present, classification, engine: {shaFull, version, sdkVersion},
 *     draws, completed, notRun, attempts, ok, valid, failed, infra, infraShare,
 *     refusals, structural, costUSD,
 *     scores: [{draw, chrf, adoption, keepEnglishDiff, keepEnglishShare, lintTotal, errors}],
 *     scoreErrors: [string] }
 *
 * `present: false` (or no arm at all) is a missing arm. DESIGN.md is the spec; the choices it
 * left open are settled in its "Deviations" section.
 */

import { fisherExact, meanVar, mhRiskDifference, newcombeUpper, normalSf, studentTQuantile, welchUpperBound, wilson } from './stats.mjs';

export const PASS = 'PASS';
export const FAIL = 'FAIL';
export const INCONCLUSIVE = 'INCONCLUSIVE';
export const INFO = 'INFO';

export const DEFAULTS = Object.freeze({
  /** Scored drafts a golden × model needs before its numbers count. */
  minValid: 2,
  /** An arm whose infra failures exceed this share of its attempts gives no evidence. */
  infraMax: 0.1,
  /** Draws per model a candidate refusal on a golden owes on top of the run's draws. */
  followUpDraws: 6,
  /** The structure rule's margin on the risk difference (candidate − baseline). */
  structureMargin: 0.065,
  /** Fisher's one-sided p below which a language FAILs on refusals. */
  refusalAlpha: 0.05,
  /** One-sided confidence level of every bound. */
  level: 0.95,
  /** One-sided 95% normal quantile, for the structure bounds. */
  zOneSided: 1.6448536,
});

/** Languages scored for keep-English (the ml edition keeps technical terms in English). */
export const KEEP_ENGLISH_LANGUAGES = ['ml'];

/**
 * Each metric's direction: `higher` is better for similarity and adoption, `lower` for the
 * distance from the gold's keep-English share. Tests orient every metric so worse is positive.
 */
export const METRICS = Object.freeze({
  chrf: { better: 'higher', label: 'chrF' },
  adoption: { better: 'higher', label: 'adoption' },
  keepEnglishDiff: { better: 'lower', label: 'keep-English difference' },
});

/**
 * Which metrics gate one golden, and which are reported only.
 *   hand         chrF gates
 *   post-edited  adoption gates; chrF gates only when neither compared model wrote the seed
 *   edition      chrF reported
 *   ml, any kind keep-English difference gates; lints reported
 */
export function gatingPlan(golden, { baseline, candidate }) {
  const gates = [];
  const reported = [];
  if (golden.kind === 'hand') gates.push('chrf');
  else if (golden.kind === 'post-edited') {
    gates.push('adoption');
    if (golden.seedModel !== baseline && golden.seedModel !== candidate) gates.push('chrf');
    else reported.push({ metric: 'chrf', note: `biased toward ${golden.seedModel}, which wrote the seed` });
  } else if (golden.kind === 'edition') {
    reported.push({ metric: 'chrf', note: 'edition page: progression only' });
  }
  if (KEEP_ENGLISH_LANGUAGES.includes(golden.language)) {
    gates.push('keepEnglishDiff');
    reported.push({ metric: 'lintTotal', note: 'ml lints (ml_metrics.py), never gating' });
  }
  return { gates, reported };
}

const isPresent = (arm) => Boolean(arm && arm.present);
const values = (arm, metric) => (arm?.scores ?? []).map((s) => s[metric]);
const finite = (xs) => xs.filter((x) => typeof x === 'number' && Number.isFinite(x));

/**
 * Why an arm's evidence cannot be used, as a list of reasons (empty when it can). Gating
 * metrics that any successful draft could not be scored on count here: a dropped draft would
 * bias the mean, so it is missing data, never a smaller sample.
 */
export function armProblems(arm, gates = [], options = {}) {
  const o = { ...DEFAULTS, ...options };
  if (!isPresent(arm)) return ['no run (missing arm)'];
  const problems = [];
  if (arm.classification !== 'report') {
    problems.push(`summary classified by ${arm.classification ?? 'nothing'}, not init --report-json`);
  }
  if (!arm.engine || !(arm.engine.shaFull || arm.engine.sha)) problems.push('the summary names no engine build');
  if (!Number.isInteger(arm.notRun)) problems.push('the summary does not say whether every draw finished');
  else if (arm.notRun > 0) problems.push(`${arm.notRun} of ${arm.draws} planned draws never finished`);
  // The share as rate-check gives it, else recomputed; infra with no way to weigh it is missing.
  const infra = arm.infra ?? 0;
  const share = Number.isFinite(arm.infraShare) ? arm.infraShare : arm.attempts > 0 ? infra / arm.attempts : infra > 0 ? null : 0;
  if (share === null) problems.push(`${infra} infra failures, but no attempt count to weigh them against`);
  else if (share > o.infraMax) problems.push(`infra failures are ${pct(share)} of attempts (above ${pct(o.infraMax)})`);
  if ((arm.scoreErrors ?? []).length) problems.push(`scoring failed: ${arm.scoreErrors.join('; ')}`);
  const scored = arm.scores ?? [];
  if (scored.length < arm.ok) problems.push(`${arm.ok - scored.length} successful drafts were not scored`);
  for (const metric of gates) {
    const missing = scored.filter((s) => typeof s[metric] !== 'number' || !Number.isFinite(s[metric]));
    if (missing.length) {
      const why = missing.flatMap((s) => s.errors ?? []);
      problems.push(
        `${METRICS[metric]?.label ?? metric} unscored on ${missing.length} draft(s)${why.length ? `: ${why[0]}` : ''}`
      );
    }
  }
  // A gating metric needs two scored drafts for its spread; a golden with none (an edition page)
  // needs two valid draws, as DESIGN.md says, and leaves its failures to the structure rule.
  if (gates.length) {
    const usable = scored.filter((s) => gates.every((m) => Number.isFinite(s[m])));
    if (usable.length < o.minValid) problems.push(`${usable.length} scored drafts (fewer than ${o.minValid})`);
  } else if ((arm.valid ?? 0) < o.minValid) {
    problems.push(`${arm.valid ?? 0} valid draws (fewer than ${o.minValid})`);
  }
  return problems;
}

/** Pooled within-golden SD: √(Σ (n_g − 1) s²_g / Σ (n_g − 1)); null below two values anywhere. */
export function pooledSd(groups) {
  let num = 0;
  let den = 0;
  for (const xs of groups) {
    const { n, variance } = meanVar(xs);
    if (n < 2) return null;
    num += (n - 1) * variance;
    den += n - 1;
  }
  return den > 0 ? Math.sqrt(num / den) : null;
}

/**
 * One metric's non-inferiority test over the goldens it gates on.
 *   D      = mean over goldens of (candidate mean − baseline mean), oriented so worse is positive
 *   upper  = D's one-sided bound (Welch–Satterthwaite; stats.mjs welchUpperBound)
 *   margin = multiplier × the pooled within-golden SD of the baseline's drafts
 * PASS when upper < margin, FAIL when D > margin, INCONCLUSIVE otherwise, and INCONCLUSIVE when
 * any stratum is short or the margin is zero (the baseline's drafts did not vary: no scale).
 * @param strata [{id, candidate: number[], baseline: number[]}] — raw metric values
 */
export function metricTest(metric, strata, { marginMultiplier = 1, level = DEFAULTS.level } = {}) {
  const sign = METRICS[metric].better === 'higher' ? -1 : 1;
  const orient = (xs) => finite(xs).map((x) => sign * x);
  const perGolden = strata.map((s) => ({
    id: s.id,
    candidate: summary(finite(s.candidate)),
    baseline: summary(finite(s.baseline)),
  }));
  const base = { metric, goldens: strata.map((s) => s.id), perGolden, marginMultiplier };
  if (!strata.length) return { ...base, outcome: INCONCLUSIVE, reason: 'no golden to test on' };
  const sd = pooledSd(strata.map((s) => finite(s.baseline)));
  const margin = sd === null ? null : marginMultiplier * sd;
  const w = welchUpperBound(strata.map((s) => ({ x: orient(s.candidate), y: orient(s.baseline) })), { level });
  const out = { ...base, d: w.d, se: w.se, df: w.df, t: w.t, upper: w.upper, margin, baselineSd: sd };
  if (w.upper === null || margin === null) {
    return { ...out, outcome: INCONCLUSIVE, reason: 'fewer than two values for an arm of a golden' };
  }
  if (w.d > margin) return { ...out, outcome: FAIL, reason: 'worse than the baseline by more than the margin' };
  if (margin === 0) return { ...out, outcome: INCONCLUSIVE, reason: "margin is zero: the baseline's drafts did not vary" };
  if (w.upper < margin) return { ...out, outcome: PASS, reason: 'bound below the margin' };
  return { ...out, outcome: INCONCLUSIVE, reason: 'bound reaches the margin' };
}

/**
 * About how often a candidate identical to the baseline PASSes a metric gated on `goldens`
 * goldens at `draws` drafts per arm: Φ((1 − t·k) / k), with k = √(2 / (draws · goldens)) the
 * standard error in margins and t the one-sided quantile on 2·goldens·(draws − 1) df. It
 * ignores the noise in the SD estimates, so read it as a guide: below about 0.8 the metric is
 * likely to come back INCONCLUSIVE however good the candidate is.
 */
export function equalPassPower(draws, goldens, { level = DEFAULTS.level, marginMultiplier = 1 } = {}) {
  if (draws < 2 || goldens < 1) return 0;
  const k = Math.sqrt(2 / (draws * goldens)) / marginMultiplier;
  const t = studentTQuantile(level, 2 * goldens * (draws - 1));
  return 1 - normalSf((1 - t * k) / k);
}

function summary(xs) {
  const { n, mean, variance } = meanVar(xs);
  return { n, mean, sd: variance === null ? null : Math.sqrt(variance) };
}

/**
 * The refusal rule for one language. Every golden is production content:
 * - a candidate refusal on a golden owes a follow-up until both models have run
 *   draws + followUpDraws draws on it (INCONCLUSIVE while owed);
 * - FAIL when the candidate refuses twice on one golden, or when Fisher's one-sided p over the
 *   language's pooled refusals is below refusalAlpha.
 * Refusals are counted over valid (non-infra) draws. A row may say `followedUp` itself (the
 * sweep, whose follow-up runs live in their own directories).
 * @param rows [{id, candidate: arm, baseline: arm, followedUp?: boolean}]
 */
export function refusalCheck(rows, { draws, followUpDraws = DEFAULTS.followUpDraws, refusalAlpha = DEFAULTS.refusalAlpha, owe = true } = {}) {
  const target = draws + followUpDraws;
  const perGolden = rows.map(({ id, candidate, baseline, followedUp }) => {
    const c = refusalCounts(candidate);
    const b = refusalCounts(baseline);
    const ran = (arm) => isPresent(arm) && arm.draws >= target && !(arm.notRun > 0);
    const done = followedUp ?? (ran(candidate) && ran(baseline));
    const owed = owe && c.refusals > 0 && !done;
    return { id, candidate: c, baseline: b, followUpOwed: owed, followUpDraws: c.refusals > 0 ? target : null };
  });
  const sum = (side, key) => perGolden.reduce((s, g) => s + g[side][key], 0);
  const cR = sum('candidate', 'refusals');
  const cN = sum('candidate', 'valid');
  const bR = sum('baseline', 'refusals');
  const bN = sum('baseline', 'valid');
  const fisher = fisherExact(cR, cN - cR, bR, bN - bR);
  const repeat = perGolden.filter((g) => g.candidate.refusals >= 2).map((g) => g.id);
  const owed = perGolden.filter((g) => g.followUpOwed).map((g) => g.id);
  const out = { perGolden, candidate: { refusals: cR, valid: cN }, baseline: { refusals: bR, valid: bN }, pGreater: fisher.greater };
  if (repeat.length) return { ...out, outcome: FAIL, reason: `the candidate refused more than once on ${repeat.join(', ')}` };
  if (cR > 0 && fisher.greater < refusalAlpha) {
    return { ...out, outcome: FAIL, reason: `candidate refusals ${cR}/${cN} against ${bR}/${bN} (Fisher one-sided p ${fmt(fisher.greater, 4)})` };
  }
  if (owed.length) return { ...out, outcome: INCONCLUSIVE, reason: `follow-up owed on ${owed.join(', ')}` };
  return { ...out, outcome: PASS, reason: cR ? `${cR} refusal(s), followed up, no repeat` : 'no candidate refusal' };
}

function refusalCounts(arm) {
  if (!isPresent(arm)) return { refusals: 0, valid: 0, draws: 0 };
  return { refusals: arm.refusals ?? 0, valid: arm.valid ?? 0, draws: arm.draws ?? 0 };
}

/**
 * The structure rule over every golden of every language: structural failures are non-infra
 * failures other than refusals, out of valid draws that were not refused. The estimate is the
 * Mantel–Haenszel risk difference (candidate − baseline) over goldens; the bound is the larger of
 * its one-sided upper bound and Newcombe's hybrid score bound on the pooled counts. PASS when the
 * bound is below the margin, FAIL when the estimate is above it. The bound never favours a run
 * with candidate failures over a clean run of the same size: with no failure in either arm it is
 * the candidate's one-sided Wilson bound, and it grows with the candidate's failures.
 * @param rows [{id, candidate: arm, baseline: arm}]
 */
export function structureCheck(rows, { structureMargin = DEFAULTS.structureMargin, zOneSided = DEFAULTS.zOneSided } = {}) {
  const tables = [];
  const missing = [];
  let cF = 0;
  let cN = 0;
  let bF = 0;
  let bN = 0;
  for (const { id, candidate, baseline } of rows) {
    if (!isPresent(candidate) || !isPresent(baseline)) {
      missing.push(id);
      continue;
    }
    const c = structuralCounts(candidate);
    const b = structuralCounts(baseline);
    tables.push([[c.failures, c.n - c.failures], [b.failures, b.n - b.failures]]);
    cF += c.failures;
    cN += c.n;
    bF += b.failures;
    bN += b.n;
  }
  const mh = mhRiskDifference(tables, { zOneSided });
  const out = { margin: structureMargin, candidate: { failures: cF, n: cN }, baseline: { failures: bF, n: bN }, missing, mh };
  if (missing.length) return { ...out, outcome: INCONCLUSIVE, bound: null, reason: `missing arms on ${missing.join(', ')}` };
  if (!cN || !bN) return { ...out, outcome: INCONCLUSIVE, bound: null, reason: 'no valid draws' };
  // The larger of the MH bound and Newcombe's on the pooled counts: MH's Wald variance is too
  // tight at low counts (and zero with no events), so alone it would let a run with failures
  // bound below a clean run of the same size. Newcombe's bound is the candidate's Wilson bound
  // when neither arm fails, and grows with the candidate's failures.
  const newcombe = newcombeUpper(cF, cN, bF, bN, zOneSided);
  const bound = mh.informative ? Math.max(mh.upperOneSided, newcombe) : newcombe;
  const rd = mh.informative ? mh.rd : cF / cN - bF / bN;
  const how = mh.informative && mh.upperOneSided >= newcombe ? 'MH bound' : cF || bF ? 'Newcombe bound' : 'no structural failure; Wilson bound';
  const res = { ...out, bound, newcombe, rd };
  if (rd > structureMargin) return { ...res, outcome: FAIL, reason: 'risk difference above the margin' };
  if (bound < structureMargin) return { ...res, outcome: PASS, reason: `${how} below the margin` };
  return { ...res, outcome: INCONCLUSIVE, reason: `${how} reaches the margin${cF || bF ? '' : ' (too few draws)'}` };
}

/**
 * What the structure rule can reach on a clean run: the bound with no structural failure in n
 * candidate drafts, and the fewest drafts whose clean bound is below the margin.
 */
export function cleanStructure(n, { structureMargin = DEFAULTS.structureMargin, zOneSided = DEFAULTS.zOneSided } = {}) {
  let needed = 1;
  while (wilson(0, needed, zOneSided).hi >= structureMargin) needed++;
  return { bound: wilson(0, n, zOneSided).hi, needed, margin: structureMargin };
}

function structuralCounts(arm) {
  const refusals = arm.refusals ?? 0;
  return { failures: arm.structural ?? 0, n: Math.max(0, (arm.valid ?? 0) - refusals) };
}

/** FAIL outranks INCONCLUSIVE outranks PASS. */
export function combine(outcomes) {
  if (outcomes.includes(FAIL)) return FAIL;
  if (outcomes.includes(INCONCLUSIVE)) return INCONCLUSIVE;
  return PASS;
}

/**
 * The whole evaluation.
 * @param input {
 *   goldens: [{id, language, kind, seedModel?, lecture}],   // from the manifest
 *   baseline, candidate, also: [model], draws,
 *   arms: {[goldenId]: {[model]: arm}},
 *   marginMultipliers?: {[language]: number},
 *   sweep?: {language, lectures: [{id, candidate: arm, baseline: arm}]} | null,
 *   options?: overrides of DEFAULTS }
 */
export function evaluate(input) {
  const { goldens, baseline, candidate, also = [], draws, arms } = input;
  const o = { ...DEFAULTS, ...(input.options ?? {}) };
  const languages = [...new Set(goldens.map((g) => g.language))];
  const armOf = (id, model) => arms?.[id]?.[model];

  const engines = engineCheck(goldens, [baseline, candidate, ...also], armOf);
  const structure = {};
  for (const model of [candidate, ...also]) {
    structure[model] = structureCheck(
      goldens.map((g) => ({ id: g.id, candidate: armOf(g.id, model), baseline: armOf(g.id, baseline) })),
      o
    );
  }

  const followUps = [];
  const out = [];
  for (const language of languages) {
    const lg = goldens.filter((g) => g.language === language);
    const comparisons = [];
    for (const model of [candidate, ...also]) {
      const role = model === candidate ? 'candidate' : 'also';
      const cmp = compare(lg, model, role, {
        baseline,
        candidate,
        draws,
        armOf,
        o,
        marginMultiplier: input.marginMultipliers?.[language] ?? 1,
        structure: structure[model],
        engines,
        sweep: input.sweep && input.sweep.language === language && role === 'candidate' ? input.sweep : null,
      });
      comparisons.push(cmp);
      if (role === 'candidate') {
        for (const g of cmp.refusals.perGolden) {
          if (g.followUpOwed) followUps.push({ id: g.id, language, draws: g.followUpDraws, models: [baseline, candidate] });
        }
      }
    }
    out.push({ language, verdict: comparisons[0].verdict, comparisons });
  }
  return { baseline, candidate, also, draws, options: o, engines, structure, followUps, languages: out };
}

function compare(lg, model, role, ctx) {
  const { baseline, candidate, draws, armOf, o, marginMultiplier, structure, engines, sweep } = ctx;
  const plans = lg.map((g) => ({ golden: g, plan: gatingPlan(g, { baseline, candidate: model }) }));
  const missing = [];
  for (const { golden, plan } of plans) {
    for (const [m, arm] of [[model, armOf(golden.id, model)], [baseline, armOf(golden.id, baseline)]]) {
      for (const p of armProblems(arm, plan.gates, o)) missing.push(`${golden.id} × ${m}: ${p}`);
    }
  }
  if (!engines.consistent) missing.push(`engines differ across runs: ${engines.detail}`);
  for (const l of sweep?.lectures ?? []) {
    if (!isPresent(l.candidate) || !(l.candidate.valid >= 1)) missing.push(`sweep ${l.id} × ${model}: no valid draw`);
  }

  const metricNames = [...new Set(plans.flatMap((p) => p.plan.gates))];
  const metrics = metricNames.map((metric) =>
    metricTest(
      metric,
      plans
        .filter((p) => p.plan.gates.includes(metric))
        .map(({ golden }) => ({
          id: golden.id,
          candidate: values(armOf(golden.id, model), metric),
          baseline: values(armOf(golden.id, baseline), metric),
        })),
      { marginMultiplier, level: o.level }
    )
  );
  const reported = [];
  for (const { golden, plan } of plans) {
    for (const r of plan.reported) {
      reported.push({
        id: golden.id,
        metric: r.metric,
        note: r.note,
        candidate: summary(finite(values(armOf(golden.id, model), r.metric))),
        baseline: summary(finite(values(armOf(golden.id, baseline), r.metric))),
      });
    }
  }
  const rows = lg.map((g) => ({ id: g.id, candidate: armOf(g.id, model), baseline: armOf(g.id, baseline) }));
  const refusals = refusalCheck(rows, { draws, followUpDraws: o.followUpDraws, refusalAlpha: o.refusalAlpha, owe: role === 'candidate' });
  const sweepCheck = sweep
    ? refusalCheck(sweep.lectures, { draws: 1, followUpDraws: o.followUpDraws, refusalAlpha: o.refusalAlpha })
    : null;

  const rules = [
    ...metrics.map((m) => ({ rule: `${METRICS[m.metric].label} (${m.goldens.length} golden${m.goldens.length === 1 ? '' : 's'})`, outcome: m.outcome, reason: m.reason })),
    { rule: 'refusals', outcome: refusals.outcome, reason: refusals.reason },
    ...(sweepCheck ? [{ rule: 'sweep refusals', outcome: sweepCheck.outcome, reason: sweepCheck.reason }] : []),
    { rule: 'structure (all languages)', outcome: structure.outcome, reason: structure.reason },
    ...(missing.length ? [{ rule: 'data', outcome: INCONCLUSIVE, reason: `${missing.length} problem(s): ${missing[0]}${missing.length > 1 ? ' …' : ''}` }] : []),
  ];
  const decided = combine(rules.map((r) => r.outcome));
  return {
    model,
    role,
    verdict: role === 'candidate' ? decided : INFO,
    outcome: decided,
    rules,
    metrics,
    reported,
    refusals,
    sweep: sweepCheck,
    missing,
  };
}

/** Every present arm must come from one engine build and one SDK. */
export function engineCheck(goldens, models, armOf) {
  const seen = new Map();
  for (const g of goldens) {
    for (const m of models) {
      const arm = armOf(g.id, m);
      if (!isPresent(arm) || !arm.engine) continue;
      const key = `${arm.engine.shaFull ?? arm.engine.sha} · ${arm.engine.version} · SDK ${arm.engine.sdkVersion}`;
      if (!seen.has(key)) seen.set(key, []);
      seen.get(key).push(`${g.id} × ${m}`);
    }
  }
  const keys = [...seen.keys()];
  return {
    consistent: keys.length <= 1,
    engines: keys,
    detail: keys.length > 1 ? keys.map((k) => `${k} (${seen.get(k).length} arms, e.g. ${seen.get(k)[0]})`).join('; ') : '',
  };
}

/** Per language × model aggregates for history rows and the report. */
export function aggregate(goldens, model, armOf) {
  const arms = goldens.map((g) => armOf(g.id, model)).filter(isPresent);
  const s = (k) => arms.reduce((t, a) => t + (a[k] ?? 0), 0);
  const metrics = {};
  for (const name of ['chrf', 'adoption', 'keepEnglishDiff', 'keepEnglishShare', 'lintTotal']) {
    const xs = finite(arms.flatMap((a) => values(a, name)));
    if (xs.length) {
      const { n, mean, sd } = summary(xs);
      metrics[name] = { mean: round(mean, 6), sd: sd === null ? null : round(sd, 6), n };
    }
  }
  const out = arms.flatMap((a) => a.outputTokens ?? []);
  const thinking = arms.flatMap((a) => a.thinkingTokens ?? []);
  const priced = arms.flatMap((a) => a.draftCosts ?? []);
  return {
    goldens: arms.length,
    draws: s('draws'),
    attempts: s('attempts'),
    valid: s('valid'),
    ok: s('ok'),
    infra: s('infra'),
    structuralFailures: s('structural'),
    refusals: s('refusals'),
    costUSD: round(s('costUSD'), 6),
    meanCostPerDraftUSD: priced.length ? round(priced.reduce((a, b) => a + b, 0) / priced.length, 6) : null,
    meanOutputTokens: out.length ? Math.round(out.reduce((a, b) => a + b, 0) / out.length) : null,
    meanThinkingTokens: thinking.length ? Math.round(thinking.reduce((a, b) => a + b, 0) / thinking.length) : null,
    metrics,
  };
}

function round(x, d) {
  if (x === null || x === undefined || !Number.isFinite(x)) return null;
  const f = 10 ** d;
  return Math.round(x * f) / f;
}

function pct(x) {
  return `${(100 * x).toFixed(1)}%`;
}

function fmt(x, d) {
  return x === null || x === undefined ? '—' : Number(x).toFixed(d);
}
