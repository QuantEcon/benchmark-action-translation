// The cost plan: what a run will draw and roughly what it will cost, from the manifest's byte
// sizes and the engine's own prices and request policies. Spends nothing and needs no key.
import { cleanStructure, equalPassPower, gatingPlan, METRICS } from './rules.mjs';

/**
 * The cost model DESIGN.md takes from action-translation PR #395's planner. Prices are not
 * here: they come from the engine (dist/model-pricing.js).
 */
export const ASSUMPTIONS = Object.freeze({
  /** Output tokens per byte of English source. fr is measured; the rest are estimates. */
  outPerByte: { fr: 0.566, 'zh-cn': 0.49, fa: 0.68, ml: 0.75 },
  measured: ['fr'],
  /** Uncached input: the document and the volatile part of the prompt. */
  inPerByte: 0.33,
  inFixed: 700,
  /** The cached prompt prefix (instructions, glossary, rules), tokens. */
  cachedPrefix: { ml: 15600, fr: 15300, fa: 12500, 'zh-cn': 10700 },
  /** Tokenizer factor against Sonnet's. Opus 5.6 is assumed to tokenize as Opus 5.5 does. */
  tokenizerFactor: { 'claude-opus-5-5': 1.2, 'claude-opus-5-6': 1.2 },
  tokenizerAssumed: ['claude-opus-5-6'],
  /** Thinking tokens per draft for a model that always thinks. Unmeasured. */
  thinkingPerDraft: 2000,
  /** The run stops when what it has spent reaches this multiple of the plan. */
  stopFactor: 1.5,
  /** A candidate refusal owes this many more draws per model. */
  followUpDraws: 6,
  /**
   * rate-check's --parallel: the draws it starts together. None of a batch finds the prompt
   * cache warm, so every draw of a cell's first batch is priced as writing the cached prefix.
   */
  parallel: 6,
  /** The sweep draws the candidate once per lecture in this language. */
  sweepLanguage: 'zh-cn',
});

export class PlanError extends Error {}

/** The price fields the plan reads, in dollars per M tokens. */
export const PRICE_FIELDS = Object.freeze(['in', 'out', 'cacheRead', 'cacheWrite5m']);

/**
 * Why a model's price cannot be used, or null when it can: there is none, or a field the plan
 * reads is not a finite, non-negative number. A renamed field would make every estimate NaN, and
 * a NaN stop never fires (`spent >= NaN` is never true), so the plan treats it as no price.
 */
export function priceProblem(price) {
  if (!price || typeof price !== 'object') return 'the engine has no price for it';
  const show = (v) => (v === undefined ? 'missing' : typeof v === 'string' ? JSON.stringify(v) : String(v));
  const bad = PRICE_FIELDS.filter((k) => !(typeof price[k] === 'number' && Number.isFinite(price[k]) && price[k] >= 0));
  return bad.length ? `the engine's price has no usable ${bad.map((k) => `${k} (${show(price[k])})`).join(', ')}` : null;
}

const usablePrice = (engine, model) => {
  const price = engine.priceFor(model);
  return priceProblem(price) ? null : price;
};

/** One draft's estimated tokens and cost. `write`: the prompt prefix is written, not read. */
export function draftEstimate(engine, model, language, bytes, { write = false, a = ASSUMPTIONS } = {}) {
  const outRate = a.outPerByte[language];
  const prefix = a.cachedPrefix[language];
  if (outRate === undefined || prefix === undefined) {
    throw new PlanError(`no cost assumption for language ${language} (add it to ASSUMPTIONS in lib/plan.mjs)`);
  }
  const tf = a.tokenizerFactor[model] ?? 1;
  const policy = engine.requestPolicyFor(model);
  const thinking = policy.alwaysThinks ? a.thinkingPerDraft : 0;
  const output = Math.round(outRate * bytes * tf);
  const input = Math.round((a.inPerByte * bytes + a.inFixed) * tf);
  const cache = Math.round(prefix * tf);
  const price = usablePrice(engine, model);
  const usd = price
    ? ((output + thinking) * price.out + input * price.in + cache * (write ? price.cacheWrite5m : price.cacheRead)) / 1e6
    : null;
  return { output, thinking, input, cache, write, usd };
}

/** The worst case for one draft: output at the request's max_tokens cap, prefix written. */
export function draftWorst(engine, model, language, bytes, { a = ASSUMPTIONS } = {}) {
  const e = draftEstimate(engine, model, language, bytes, { write: true, a });
  const price = usablePrice(engine, model);
  const cap = engine.maxTokensFor(model, 'fullDocument');
  return price ? (cap * price.out + e.input * price.in + e.cache * price.cacheWrite5m) / 1e6 : null;
}

/**
 * One cell's estimated cost: its first batch (up to rate-check's --parallel draws, started
 * together) writes the cached prefix, and the draws after it read it. null when unpriced.
 */
export function cellUSD(engine, model, language, bytes, draws, { a = ASSUMPTIONS } = {}) {
  const w = draftEstimate(engine, model, language, bytes, { write: true, a });
  const r = draftEstimate(engine, model, language, bytes, { a });
  const writes = Math.min(draws, a.parallel);
  return w.usd === null ? null : writes * w.usd + (draws - writes) * r.usd;
}

/**
 * The plan for one run.
 * @param goldens   goldensOf(manifest, …): {id, language, kind, seedModel, lecture, source: {bytes}}
 * @param sweep     null, or [{repo, sha, lectures: [{path, bytes}], skipped: [path]}]
 */
export function buildPlan({ engine, goldens, baseline, candidate, also = [], draws, sweep = null, marginMultipliers = {}, maxCost = null, a = ASSUMPTIONS }) {
  if (maxCost !== null && !(Number.isFinite(maxCost) && maxCost > 0)) {
    throw new PlanError(`--max-cost must be a finite, positive number of dollars, not ${maxCost}`);
  }
  const models = [baseline, candidate, ...also];
  const modelInfo = models.map((model) => {
    const policy = engine.requestPolicyFor(model);
    const price = engine.priceFor(model) ?? null;
    return {
      model,
      role: model === baseline ? 'baseline' : model === candidate ? 'candidate' : 'also',
      price,
      priceProblem: priceProblem(price),
      policy: { label: policy.label, alwaysThinks: Boolean(policy.alwaysThinks) },
      maxTokens: engine.maxTokensFor(model, 'fullDocument'),
      tokenizerFactor: a.tokenizerFactor[model] ?? 1,
      tokenizerAssumed: a.tokenizerAssumed.includes(model),
    };
  });
  const rows = [];
  for (const g of goldens) {
    for (const model of models) {
      const bytes = g.source.bytes;
      const rest = draftEstimate(engine, model, g.language, bytes, { a });
      const usd = cellUSD(engine, model, g.language, bytes, draws, { a });
      const worst = draftWorst(engine, model, g.language, bytes, { a });
      rows.push({
        id: g.id,
        language: g.language,
        kind: g.kind,
        bytes,
        model,
        role: modelInfo.find((m) => m.model === model).role,
        draws,
        perDraft: rest,
        usd,
        worstUSD: worst === null ? null : worst * draws,
      });
    }
  }
  const sum = (xs) => (xs.some((x) => x === null) ? null : xs.reduce((s, x) => s + x, 0));
  const languages = [...new Set(goldens.map((g) => g.language))].map((language) => {
    const lr = rows.filter((r) => r.language === language);
    const lg = goldens.filter((g) => g.language === language);
    const gates = {};
    for (const g of lg) for (const m of gatingPlan(g, { baseline, candidate }).gates) gates[m] = (gates[m] ?? 0) + 1;
    const power = Object.entries(gates).map(([metric, n]) => ({
      metric,
      label: METRICS[metric].label,
      goldens: n,
      power: equalPassPower(draws, n, { marginMultiplier: marginMultipliers[language] ?? 1 }),
    }));
    return {
      language,
      goldens: lg.length,
      usd: sum(lr.map((r) => r.usd)),
      decidingUSD: sum(lr.filter((r) => r.role !== 'also').map((r) => r.usd)),
      // a follow-up starts long after the cell's cache has expired, so it is priced as a new cell
      followUpUSD: lg.map((g) => ({
        id: g.id,
        usd: sum([baseline, candidate].map((m) => cellUSD(engine, m, language, g.source.bytes, a.followUpDraws, { a }))),
      })),
      power,
    };
  });
  let sweepPlan = null;
  if (sweep) {
    const lang = a.sweepLanguage;
    const lectures = sweep.flatMap((s) => s.lectures.map((l, i) => {
      const e = draftEstimate(engine, candidate, lang, l.bytes, { write: i < a.parallel, a });
      return { repo: s.repo, sha: s.sha, path: l.path, bytes: l.bytes, usd: e.usd };
    }));
    const followUp = lectures.map((l) => sum([baseline, candidate].map((m) => cellUSD(engine, m, lang, l.bytes, a.followUpDraws, { a }))));
    sweepPlan = {
      language: lang,
      repos: sweep.map((s) => ({ repo: s.repo, sha: s.sha, lectures: s.lectures.length, skipped: s.skipped ?? [] })),
      lectures,
      usd: sum(lectures.map((l) => l.usd)),
      followUpUSD: { min: Math.min(...followUp.filter((x) => x !== null)), max: Math.max(...followUp.filter((x) => x !== null)) },
    };
  }
  const decidingUSD = sum(rows.filter((r) => r.role !== 'also').map((r) => r.usd));
  const alsoUSD = sum(rows.filter((r) => r.role === 'also').map((r) => r.usd));
  const totalUSD = sum([decidingUSD, alsoUSD, sweepPlan ? sweepPlan.usd : 0]);
  const unpriced = modelInfo.filter((m) => m.priceProblem).map((m) => m.model);
  return {
    schema: 'model-eval-plan/1',
    engine: { dir: engine.dir, sha: engine.sha, version: engine.version },
    baseline,
    candidate,
    also,
    draws,
    models: modelInfo,
    rows,
    languages,
    sweep: sweepPlan,
    drafts: rows.reduce((s, r) => s + r.draws, 0),
    decidingUSD,
    alsoUSD,
    totalUSD,
    worstUSD: sum(rows.map((r) => r.worstUSD)),
    structure: cleanStructure(rows.filter((r) => r.role === 'candidate').reduce((s, r) => s + r.draws, 0)),
    capUSD: maxCost ?? (totalUSD === null ? null : a.stopFactor * totalUSD),
    capFromMaxCost: maxCost !== null,
    unpriced,
    assumptions: a,
  };
}

/**
 * Why --yes must refuse this plan, or [] when it may run: a model with no usable price, or a
 * stop that is not a finite, positive amount. Either way the cost stop could never fire.
 */
export function billedRunProblems(plan) {
  const problems = plan.models.filter((m) => m.priceProblem).map((m) => `${m.model}: ${m.priceProblem}`);
  if (!(Number.isFinite(plan.capUSD) && plan.capUSD > 0)) {
    const cap = plan.capUSD === null || plan.capUSD === undefined ? 'unset' : String(plan.capUSD);
    problems.push(`the cost stop is ${cap}, not a finite, positive amount, so it could never fire`);
  }
  return problems;
}

const usd = (x, d = 2) => (x === null || x === undefined ? 'UNPRICED' : `$${x.toFixed(d)}`);
const int = (x) => Math.round(x).toLocaleString('en-US');
const pad = (s, n) => String(s).padEnd(n);
const lpad = (s, n) => String(s).padStart(n);

/** The plan as the text the maintainer reads before approving a run. */
export function formatPlan(plan, { root, names = {} } = {}) {
  const a = plan.assumptions;
  const L = [];
  L.push('model-eval plan: nothing is spent and no key is needed');
  L.push('');
  L.push(`  engine     ${plan.engine.dir}  ${plan.engine.sha ? plan.engine.sha.slice(0, 7) : '(not a git checkout)'}  package ${plan.engine.version}`);
  L.push('             prices from dist/model-pricing.js, request policies from dist/models.js');
  for (const m of plan.models) {
    const p = m.price;
    const price = m.priceProblem
      ? `NO USABLE PRICE: ${m.priceProblem} (a billed run refuses it)`
      : `$${p.in} in / $${p.out} out / $${p.cacheRead} cache read / $${p.cacheWrite5m} cache write per M tokens`;
    L.push(`  ${pad(m.role, 10)} ${pad(m.model, 18)} ${price}`);
    const extra = [
      `${m.policy.label}`,
      m.policy.alwaysThinks ? `always thinks: +${int(a.thinkingPerDraft)} thinking tokens a draft (UNMEASURED)` : 'no thinking allowance',
      `max_tokens ${int(m.maxTokens)}`,
      m.tokenizerFactor !== 1 ? `tokenizer ×${m.tokenizerFactor}${m.tokenizerAssumed ? ' (assumed)' : ''}` : null,
    ].filter(Boolean);
    L.push(`  ${pad('', 10)} ${pad('', 18)} ${extra.join(' · ')}`);
  }
  L.push(`  draws      ${plan.draws} per golden × model`);
  if (root) L.push(`  root       ${root}`);
  L.push('');
  for (const lang of plan.languages) {
    L.push(`${lang.language}${names[lang.language] ? ` (${names[lang.language]})` : ''}: ${lang.goldens} golden${lang.goldens === 1 ? '' : 's'}`);
    L.push(`  ${pad('golden', 24)} ${pad('kind', 12)} ${lpad('bytes', 7)}  ${pad('model', 18)} ${lpad('draws', 5)} ${lpad('out tok', 8)} ${lpad('think', 6)} ${lpad('$/draft', 8)} ${lpad('$ cell', 7)}`);
    let last = null;
    for (const r of plan.rows.filter((x) => x.language === lang.language)) {
      const first = r.id !== last;
      last = r.id;
      L.push(
        `  ${pad(first ? r.id : '', 24)} ${pad(first ? r.kind : '', 12)} ${lpad(first ? int(r.bytes) : '', 7)}  ${pad(r.model, 18)} ${lpad(r.draws, 5)} ${lpad(int(r.perDraft.output), 8)} ${lpad(int(r.perDraft.thinking), 6)} ${lpad(r.perDraft.usd === null ? '—' : r.perDraft.usd.toFixed(4), 8)} ${lpad(r.usd === null ? '—' : r.usd.toFixed(2), 7)}`
      );
    }
    const fu = lang.followUpUSD.map((f) => f.usd).filter((x) => x !== null);
    L.push(`  ${lang.language} subtotal ${usd(lang.usd)}${plan.also.length ? ` (deciding pair ${usd(lang.decidingUSD)})` : ''}; a follow-up after a candidate refusal: ${fu.length ? `${usd(Math.min(...fu))}–${usd(Math.max(...fu))}` : '—'} per golden`);
    for (const p of lang.power) {
      const flag = p.power < 0.8 ? '  ← likely INCONCLUSIVE even for an equal model' : '';
      L.push(`  power: ${p.label} gates on ${p.goldens} golden${p.goldens === 1 ? '' : 's'}; an equal candidate passes ~${Math.round(100 * p.power)}%${flag}`);
    }
    L.push('');
  }
  L.push('Totals');
  L.push(`  deciding pair  ${pad(usd(plan.decidingUSD), 10)} ${plan.rows.filter((r) => r.role !== 'also').reduce((s, r) => s + r.draws, 0)} drafts`);
  if (plan.also.length) L.push(`  --also         ${pad(usd(plan.alsoUSD), 10)} ${plan.rows.filter((r) => r.role === 'also').reduce((s, r) => s + r.draws, 0)} drafts (INFO only)`);
  if (plan.sweep) {
    const s = plan.sweep;
    L.push(`  sweep          ${pad(usd(s.usd), 10)} ${s.lectures.length} lectures × 1 candidate draft in ${s.language}: ${s.repos.map((r) => `${r.repo}@${r.sha.slice(0, 7)} (${r.lectures}${r.skipped.length ? `, ${r.skipped.length} skipped` : ''})`).join(', ')}`);
    L.push(`                 a refusal there owes ${a.followUpDraws} draws per model: ${usd(s.followUpUSD.min)}–${usd(s.followUpUSD.max)} each`);
  } else {
    L.push('  sweep          not planned (--sweep <repo>[,…] prices it; it lists the repositories on GitHub)');
  }
  const st = plan.structure;
  const candidateDrafts = plan.rows.filter((r) => r.role === 'candidate').reduce((s, r) => s + r.draws, 0);
  L.push(`  structure      ${candidateDrafts} candidate drafts: with no structural failure the bound is ${(100 * st.bound).toFixed(1)} pts (margin ${(100 * st.margin).toFixed(1)})${st.bound >= st.margin ? `  ← too few to PASS; a clean run needs ${st.needed}` : ''}`);
  L.push(`  total          ${usd(plan.totalUSD)}`);
  L.push(`  stop           the run stops at ${usd(plan.capUSD)}${plan.capFromMaxCost ? ' (--max-cost)' : ` (${a.stopFactor}× the total; --max-cost to change)`}, follow-ups included`);
  L.push(`  worst case     ${usd(plan.worstUSD)} if every draft ran to its max_tokens cap (the stop ends the run first)`);
  if (plan.unpriced.length) L.push(`  UNPRICED       ${plan.unpriced.join(', ')}: no usable price in the engine, so --yes refuses to run`);
  L.push('');
  L.push('Assumptions (DESIGN.md, from action-translation PR #395):');
  L.push(`  output tokens per source byte: ${Object.entries(a.outPerByte).map(([k, v]) => `${k} ${v} (${a.measured.includes(k) ? 'measured' : 'estimated'})`).join(', ')}`);
  L.push(`  $/draft is a draft that reads the cached prefix; each cell's first batch (up to ${a.parallel} drafts, rate-check's --parallel) is priced as writing it`);
  L.push(`  input ${a.inPerByte} tokens per byte + ${a.inFixed}; cached prefix ${Object.entries(a.cachedPrefix).map(([k, v]) => `${k} ${(v / 1000).toFixed(1)}K`).join(', ')}, read by the draws after the first batch`);
  L.push(`  thinking: ${int(a.thinkingPerDraft)} tokens a draft for every model that always thinks (UNMEASURED; history/ will hold the measured figure)`);
  return L.join('\n');
}
