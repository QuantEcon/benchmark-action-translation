#!/usr/bin/env node
// model-eval: evaluate a candidate Claude model against the baseline on the golden set, through
// the engine's own rate-check and `translate init --report-json`. DESIGN.md is the spec.
//
//   node bin/model-eval.mjs --engine <built action-translation checkout> \
//        --baseline claude-sonnet-5 --candidate claude-sonnet-5-6 [--also claude-opus-5-6] \
//        [--languages ml,fr,zh-cn,fa] [--draws 6] [--root DIR] (--plan | --yes) [--record] \
//        [--sweep lecture-python-programming[,…]] [--max-cost USD] [--out DIR] [--manifest FILE]
//
// --plan spends nothing and needs no key. --yes draws (billed: it needs ANTHROPIC_API_KEY and a
// maintainer's go-ahead), scores, applies the rules and writes reports/<date>-<cand>-vs-<base>/.
// Exit 0 = every language PASS; 1 = a FAIL or INCONCLUSIVE (or the cost stop, which a draw
// report with no cost also trips); 2 = usage or setup; 130 = interrupted (no report: rerun to
// resume).
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DEFAULT_MANIFEST, REPO_ROOT, goldensOf, loadManifest } from '../lib/manifest.mjs';
import { fetchGoldens } from '../lib/fetch.mjs';
import { EngineError, loadEngine, preflight } from '../lib/engine.mjs';
import { ASSUMPTIONS, PlanError, billedRunProblems, buildPlan, formatPlan } from '../lib/plan.mjs';
import { evaluate, PASS } from '../lib/rules.mjs';
import { buildReport, formatReport, historyRows, localDate, reportDirName, scrubPaths } from '../lib/report.mjs';
import {
  Supervisor,
  downloadLectures,
  isInside,
  listLectures,
  mergeArms,
  rateCheckArgs,
  readArm,
  readSummary,
  armFromCell,
  runDirOf,
  scoreGolden,
  spentUSD,
  sweepDirOf,
  sweepRepo,
} from '../lib/run.mjs';

const USAGE = `usage: model-eval.mjs --engine DIR --baseline MODEL --candidate MODEL (--plan | --yes)
         [--also MODEL[,MODEL]] [--languages a,b] [--draws N] [--root DIR] [--record]
         [--sweep REPO[,REPO]] [--max-cost USD] [--out DIR] [--manifest FILE]

  --engine     a built action-translation checkout (prices, policies, rate-check, CLI)
  --plan       print what a run would draw and cost; spends nothing, needs no key
  --yes        run it (billed): fetch, draw, score, apply the rules, write the report
  --draws      drafts per golden × model (default 6, at least 2)
  --root       working directory for goldens, runs and logs
               (default ~/.cache/benchmark-action-translation/<baseline>__<candidate>)
  --record     append one row per language × model to <out>/history/<lang>.jsonl
  --sweep      also draw the candidate once per lecture of these source repositories
               (owner defaults to QuantEcon) in zh-cn; a refusal there owes 6 draws per model
  --max-cost   stop the run when it has spent this much (default 1.5× the plan)
  --out        where reports/ and history/ are written (default this repository)`;

class UsageError extends Error {}

function parseArgs(argv) {
  const o = { draws: 6, also: [], manifest: DEFAULT_MANIFEST, out: REPO_ROOT, maxCost: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const value = () => {
      const v = argv[++i];
      if (v === undefined || v.startsWith('--')) throw new UsageError(`${a} needs a value`);
      return v;
    };
    const list = () => value().split(',').map((s) => s.trim()).filter(Boolean);
    if (a === '--engine') o.engine = value();
    else if (a === '--baseline') o.baseline = value();
    else if (a === '--candidate') o.candidate = value();
    else if (a === '--also') o.also = list();
    else if (a === '--languages') o.languages = list();
    else if (a === '--draws') o.draws = Number(value());
    else if (a === '--root') o.root = value();
    else if (a === '--plan') o.plan = true;
    else if (a === '--yes') o.yes = true;
    else if (a === '--record') o.record = true;
    else if (a === '--sweep') o.sweep = list();
    else if (a === '--max-cost') o.maxCost = Number(value());
    else if (a === '--out') o.out = value();
    else if (a === '--manifest') o.manifest = value();
    else if (a === '-h' || a === '--help') o.help = true;
    else throw new UsageError(`unknown argument ${a}`);
  }
  if (o.help) return o;
  for (const k of ['engine', 'baseline', 'candidate']) if (!o[k]) throw new UsageError(`--${k} is required`);
  if (Boolean(o.plan) === Boolean(o.yes)) throw new UsageError('give exactly one of --plan and --yes');
  if (!Number.isInteger(o.draws) || o.draws < 2) throw new UsageError('--draws must be a whole number, at least 2');
  if (o.maxCost !== null && !(Number.isFinite(o.maxCost) && o.maxCost > 0)) {
    throw new UsageError('--max-cost must be a finite, positive number of dollars');
  }
  const models = [o.baseline, o.candidate, ...o.also];
  if (new Set(models).size !== models.length) throw new UsageError('the baseline, the candidate and --also models must all differ');
  if (o.record && o.plan) throw new UsageError('--record goes with --yes');
  return o;
}

const log = (...a) => console.log(...a);

async function main() {
  const o = parseArgs(process.argv.slice(2));
  if (o.help) {
    console.log(USAGE);
    return 0;
  }
  const manifest = loadManifest(path.resolve(o.manifest));
  const languages = o.languages ?? Object.keys(manifest.languages);
  const unknown = languages.filter((l) => !manifest.languages[l]);
  if (unknown.length) throw new UsageError(`unknown language(s): ${unknown.join(', ')}`);
  const goldens = goldensOf(manifest, { languages });
  const engine = await loadEngine(o.engine);
  const root = path.resolve(o.root ?? path.join(os.homedir(), '.cache', 'benchmark-action-translation', `${o.baseline}__${o.candidate}`));
  if (isInside(root, REPO_ROOT)) throw new UsageError(`--root must be outside this repository: ${root}`);
  if (isInside(root, engine.dir)) throw new UsageError(`--root must be outside the engine checkout: ${root}`);
  const out = path.resolve(o.out);
  const names = Object.fromEntries(languages.map((l) => [l, manifest.languages[l].name]));
  const marginMultipliers = Object.fromEntries(languages.map((l) => [l, manifest.languages[l].marginMultiplier ?? 1]));

  let listings = null;
  if (o.sweep) {
    if (!languages.includes(ASSUMPTIONS.sweepLanguage)) {
      throw new UsageError(`--sweep runs in ${ASSUMPTIONS.sweepLanguage} and counts toward its verdict, so --languages must include ${ASSUMPTIONS.sweepLanguage}`);
    }
    log(`Listing ${o.sweep.length} source repositor${o.sweep.length === 1 ? 'y' : 'ies'} on GitHub for the sweep…`);
    listings = await Promise.all(o.sweep.map((r) => listLectures(sweepRepo(r))));
  }
  const plan = buildPlan({
    engine,
    goldens,
    baseline: o.baseline,
    candidate: o.candidate,
    also: o.also,
    draws: o.draws,
    sweep: listings,
    marginMultipliers,
    maxCost: o.maxCost,
  });
  log(formatPlan(plan, { root, names }));
  if (o.plan) return 0;

  // ── --yes ────────────────────────────────────────────────────────────────────
  log('');
  if (!process.env.ANTHROPIC_API_KEY) throw new UsageError('--yes needs ANTHROPIC_API_KEY (billed calls); --plan needs none');
  const unrunnable = billedRunProblems(plan);
  if (unrunnable.length) {
    throw new UsageError(`the cost stop cannot work, so the run is refused:\n  ${unrunnable.join('\n  ')}`);
  }
  const problems = preflight(engine, { languages });
  if (problems.length) throw new EngineError(`the engine is not ready for a run:\n  ${problems.join('\n  ')}`);
  mkdirSync(root, { recursive: true });
  const models = [o.baseline, o.candidate, ...o.also];
  // This run's directories, and only these, count toward its stop.
  const spendDirs = () => [
    ...goldens.flatMap((g) => models.map((m) => runDirOf(root, g.id, m))),
    ...(listings ?? []).map((l) => sweepDirOf(root, l.repo, l.sha)),
  ];
  const already = spentUSD(spendDirs());
  if (already.unpriced) {
    throw new UsageError(`${root} holds ${already.unpriced} draw report(s) of this evaluation with no costUSD, which the cost stop cannot count; move those runs aside or choose another --root`);
  }
  if (already.usd > 0) log(`${root} already holds runs of this evaluation that spent $${already.usd.toFixed(2)}; they count toward the stop.`);

  log('Fetching and verifying the goldens…');
  const goldensDir = path.join(root, 'goldens');
  try {
    await fetchGoldens(goldens, { out: goldensDir });
  } catch (e) {
    throw new EngineError(`the goldens: ${e.message}`);
  }

  const sup = new Supervisor({
    engine,
    root,
    spendDirs,
    capUSD: plan.capUSD,
    pollMs: Number(process.env.MODEL_EVAL_POLL_MS) || 15000,
    log,
  });
  const job = (g, model, draws) => {
    const runDir = runDirOf(root, g.id, model);
    return {
      label: `${g.id} × ${model}`,
      runDir,
      args: rateCheckArgs({
        sourceDir: path.join(goldensDir, g.id, 'src'),
        fixtures: [g.lecture],
        language: g.language,
        localize: g.localize,
        model,
        draws,
        runDir,
      }),
    };
  };
  const followUpsRun = [];
  const target = o.draws + ASSUMPTIONS.followUpDraws;
  let sweep = null;
  try {
    log(`Drawing the deciding pair (${o.baseline}, ${o.candidate}), one golden at a time…`);
    for (const g of goldens) {
      if (sup.stopped) break;
      await sup.batch([job(g, o.baseline, o.draws), job(g, o.candidate, o.draws)]);
    }
    for (const g of goldens) {
      if (sup.stopped) break;
      const cand = readArm(runDirOf(root, g.id, o.candidate));
      const base = readArm(runDirOf(root, g.id, o.baseline));
      if (!(cand.present && cand.refusals > 0)) continue;
      if (cand.draws >= target && base.present && base.draws >= target && !cand.notRun && !base.notRun) continue;
      log(`Follow-up: ${o.candidate} refused on ${g.id}; drawing both models to ${target}.`);
      await sup.batch([job(g, o.baseline, target), job(g, o.candidate, target)]);
    }
    if (o.also.length && !sup.stopped) {
      log(`Drawing --also (${o.also.join(', ')})…`);
      for (const g of goldens) {
        if (sup.stopped) break;
        await sup.batch(o.also.map((m) => job(g, m, o.draws)));
      }
    }
    if (listings && !sup.stopped) sweep = await runSweep({ listings, sup, root, manifest, o, log });
  } finally {
    sup.close();
  }
  if (sup.stopped?.reason === 'interrupted') {
    log(`\nInterrupted: ${sup.stopped.detail}. Draws in flight stay unfinished; rerun the same command to resume.`);
    return 130;
  }
  if (sup.stopped?.reason === 'error') {
    log(`\nStopped: ${sup.stopped.detail}. No report written.`);
    return 2;
  }

  // Goldens whose deciding pair holds more than --draws. Where the candidate refused, that is a
  // follow-up, this run's or an earlier one's. Otherwise the draws come from an earlier, larger run
  // in this root (rate-check resumes a cell and never shrinks it), and are named apart. Either way
  // the rules read every draw a cell holds, and the arms table gives each cell's count.
  const extraDraws = [];
  for (const g of goldens) {
    const cand = readArm(runDirOf(root, g.id, o.candidate));
    const base = readArm(runDirOf(root, g.id, o.baseline));
    if (!(cand.present && base.present)) continue;
    const n = Math.min(cand.draws, base.draws);
    if (n > o.draws) (cand.refusals > 0 ? followUpsRun : extraDraws).push({ id: g.id, draws: n });
  }
  log('Scoring…');
  const arms = {};
  for (const g of goldens) {
    arms[g.id] = Object.fromEntries(models.map((m) => [m, readArm(runDirOf(root, g.id, m))]));
    scoreGolden(g, arms[g.id], { goldensDir, engine });
  }
  const evaluation = evaluate({
    goldens,
    baseline: o.baseline,
    candidate: o.candidate,
    also: o.also,
    draws: o.draws,
    arms,
    marginMultipliers,
    sweep: sweep ? { language: sweep.language, lectures: sweep.rows } : null,
  });
  const date = localDate();
  const subset = languages.length < Object.keys(manifest.languages).length ? languages : null;
  const dirName = reportDirName(date, o.baseline, o.candidate, subset);
  const reportDir = path.join(out, 'reports', dirName);
  const reportPath = `reports/${dirName}/report.json`;
  const report = buildReport({
    evaluation,
    goldens,
    arms,
    engine,
    plan,
    run: { root, spentUSD: spentUSD(spendDirs()).usd, stopped: sup.stopped, followUpsRun, extraDraws },
    sweep: sweep ? sweep.report : null,
    date,
    generatedAt: new Date().toISOString(),
    home: os.homedir(),
  });
  mkdirSync(reportDir, { recursive: true });
  const scrub = (text) => scrubPaths(text, { root, home: os.homedir(), engine: engine.dir });
  writeFileSync(path.join(reportDir, 'report.json'), scrub(`${JSON.stringify(report, null, 2)}\n`));
  writeFileSync(path.join(reportDir, 'REPORT.md'), scrub(`${formatReport(report)}\n`));
  log(`\nReport: ${path.join(reportDir, 'REPORT.md')}`);
  for (const l of report.languages) log(`  ${l.language.padEnd(6)} ${l.verdict}`);

  if (o.record) {
    if (sup.stopped) {
      const why = sup.stopped.reason === 'cost' ? 'at its cost limit' : `early (${sup.stopped.detail})`;
      log(`Not recorded: the run stopped ${why}, so its numbers are partial (history holds complete evaluations).`);
    } else {
      const histDir = path.join(out, 'history');
      mkdirSync(histDir, { recursive: true });
      const previous = {};
      for (const l of report.languages) {
        const file = path.join(histDir, `${l.language}.jsonl`);
        previous[l.language] = existsSync(file)
          ? readFileSync(file, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line))
          : [];
      }
      const rows = historyRows(report, reportPath, previous);
      for (const [lang, lines] of Object.entries(rows)) {
        appendFileSync(path.join(histDir, `${lang}.jsonl`), lines.map((r) => `${JSON.stringify(r)}\n`).join(''));
        log(`Recorded ${lines.length} rows in ${path.join(histDir, `${lang}.jsonl`)}`);
      }
    }
  }
  return report.languages.every((l) => l.verdict === PASS) && !sup.stopped ? 0 : 1;
}

/** The sweep: the candidate once per lecture, then 6 draws per model wherever it refused. */
async function runSweep({ listings, sup, root, manifest, o, log }) {
  const language = ASSUMPTIONS.sweepLanguage;
  const localize = manifest.languages[language].localize;
  const rows = [];
  const repos = [];
  for (const listing of listings) {
    const dir = sweepDirOf(root, listing.repo, listing.sha);
    const src = path.join(dir, 'src');
    log(`Sweep: ${listing.repo}@${listing.sha.slice(0, 7)}, ${listing.lectures.length} lectures in ${language}…`);
    await downloadLectures(listing, src);
    repos.push({ repo: listing.repo, sha: listing.sha, lectures: listing.lectures.length, skipped: listing.skipped });
    const runDir = path.join(dir, 'runs', o.candidate);
    await sup.batch([{
      label: `sweep ${listing.repo} × ${o.candidate}`,
      runDir,
      args: rateCheckArgs({ sourceDir: src, fixtures: listing.lectures.map((l) => l.name), language, localize, model: o.candidate, draws: 1, runDir }),
    }]);
    const summary = readSummary(runDir);
    for (const l of listing.lectures) {
      const cell = summary?.cells?.find((c) => c.fixture === l.name && c.language === language);
      const first = cell ? armFromCell(summary, cell, runDir) : { present: false };
      const stem = l.name.replace(/\.md$/, '');
      const fu = (m) => path.join(dir, 'followup', stem, m);
      if (first.present && first.refusals > 0 && !sup.stopped) {
        log(`Sweep follow-up: ${o.candidate} refused on ${l.name}; ${ASSUMPTIONS.followUpDraws} draws per model.`);
        await sup.batch([o.baseline, o.candidate].map((m) => ({
          label: `sweep ${listing.repo}/${stem} × ${m}`,
          runDir: fu(m),
          args: rateCheckArgs({ sourceDir: src, fixtures: [l.name], language, localize, model: m, draws: ASSUMPTIONS.followUpDraws, runDir: fu(m) }),
        })));
      }
      const fuCand = readArm(fu(o.candidate));
      const fuBase = readArm(fu(o.baseline));
      const ran = (a) => a.present && a.draws >= ASSUMPTIONS.followUpDraws && !a.notRun;
      rows.push({
        id: `${listing.repo}/${l.name}`,
        candidate: mergeArms(first, fuCand),
        baseline: fuBase.present ? fuBase : undefined,
        // No refusal owes nothing; a refusal is followed up once both models ran their draws.
        followedUp: !(first.present && first.refusals > 0) || (ran(fuCand) && ran(fuBase)),
      });
    }
  }
  const brief = (a) => (a?.present ? { refusals: a.refusals, valid: a.valid, draws: a.draws } : null);
  return {
    language,
    rows,
    report: { language, repos, lectures: rows.map((r) => ({ id: r.id, candidate: brief(r.candidate), baseline: brief(r.baseline), followUpOwed: !r.followedUp })) },
  };
}

main().then(
  (code) => process.exit(code),
  (e) => {
    if (e instanceof UsageError) {
      console.error(`model-eval: ${e.message}\n\n${USAGE}`);
      process.exit(2);
    }
    if (e instanceof EngineError || e instanceof PlanError) {
      console.error(`model-eval: ${e.message}`);
      process.exit(2);
    }
    console.error(`model-eval: ${e.stack ?? e.message}`);
    process.exit(2);
  }
);
