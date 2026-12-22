// The report a model-change decision cites (REPORT.md and report.json), and the history rows
// --record appends. Pure: callers do the writing.
import { realpathSync } from 'node:fs';
import path from 'node:path';
import { aggregate, METRICS } from './rules.mjs';

export const REPORT_SCHEMA = 'model-eval-report/1';

/**
 * reports/<date>-<candidate>-vs-<baseline>/, with the languages appended when the run covered
 * only some of the manifest's, so a top-up run (say `--languages ml --draws 14`) does not
 * overwrite the full run's report.
 */
export const reportDirName = (date, baseline, candidate, languages = null) =>
  `${date}-${candidate}-vs-${baseline}${languages ? `-${languages.join('-')}` : ''}`;

/** A path's spellings, longest first: as given, and with symlinks resolved (/tmp → /private/tmp). */
function spellings(p) {
  if (!p) return [];
  const out = new Set([path.resolve(p)]);
  try {
    out.add(realpathSync(p));
  } catch {
    /* gone: the spelling given is all there is */
  }
  return [...out].filter((s) => s.length > 1).sort((a, b) => b.length - a.length);
}

/**
 * Where `p` sits, written without a local path: `<root>/…` at or below the run's root, `~/…` at
 * or below the home directory, or null when it is below neither.
 */
export function placeOf(p, { root, home }) {
  for (const [base, label] of [[root, '<root>'], [home, '~']]) {
    for (const b of spellings(base)) {
      for (const q of spellings(p)) {
        const rel = path.relative(b, q);
        if (rel === '') return label;
        if (!rel.startsWith('..') && !path.isAbsolute(rel)) return `${label}/${rel}`;
      }
    }
  }
  return null;
}

// A prefix is replaced only where a path can start (the start of a line, or after a delimiter)
// and where a path segment ends (a separator, a delimiter, a sentence's full stop, or the end):
// so /a/root2 is not the root /a/root, and /Users/mmcky is not the home /Users/mm.
const PATH_START = '(?<=^|[\\s"\'`(\\[{<=,;:/])';
const SEGMENT_END = '(?=$|[/\\s"\'`)\\]}>,;:]|\\.(?:\\s|$))';
const escapeRegExp = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Reports are committed to a public repository: no local path in them. The run's root becomes
 * `<root>`, the home directory `~`, and an engine checkout outside both `<engine>`, in each
 * spelling a path can take (as given, and with symlinks resolved, as rate-check writes it on
 * macOS). Only whole path segments are replaced.
 */
export function scrubPaths(text, { root, home, engine = null }) {
  const engineOutside = engine && placeOf(engine, { root, home }) === null;
  const pairs = [
    ...spellings(root).map((s) => [s, '<root>']),
    ...spellings(home).map((s) => [s, '~']),
    ...(engineOutside ? spellings(engine).map((s) => [s, '<engine>']) : []),
  ].sort((a, b) => b[0].length - a[0].length);
  let t = text;
  for (const [from, to] of pairs) t = t.replace(new RegExp(`${PATH_START}${escapeRegExp(from)}${SEGMENT_END}`, 'gm'), to);
  return t;
}

/** The local calendar date, YYYY-MM-DD. */
export function localDate(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/**
 * @param ctx {evaluation, goldens, arms, engine, plan, run: {root, spentUSD, stopped, followUpsRun},
 *             sweep, date, generatedAt, reportPath}
 */
export function buildReport(ctx) {
  const { evaluation: ev, goldens, arms, engine, plan, run, date, generatedAt } = ctx;
  const models = [ev.baseline, ev.candidate, ...ev.also];
  const armOf = (id, m) => arms[id]?.[m];
  const roleOf = (m) => (m === ev.baseline ? 'baseline' : m === ev.candidate ? 'candidate' : 'also');
  const sdk = [...new Set(goldens.flatMap((g) => models.map((m) => armOf(g.id, m)?.engine?.sdkVersion).filter(Boolean)))];
  const armRows = [];
  for (const g of goldens) {
    for (const m of models) {
      const a = armOf(g.id, m);
      const metric = (k) => {
        const xs = (a?.scores ?? []).map((s) => s[k]).filter((x) => typeof x === 'number');
        if (!xs.length) return null;
        const mean = xs.reduce((s, x) => s + x, 0) / xs.length;
        const sd = xs.length > 1 ? Math.sqrt(xs.reduce((s, x) => s + (x - mean) ** 2, 0) / (xs.length - 1)) : null;
        return { mean, sd, n: xs.length };
      };
      armRows.push({
        id: g.id,
        language: g.language,
        kind: g.kind,
        model: m,
        role: roleOf(m),
        present: Boolean(a?.present),
        verdict: a?.verdict ?? null,
        draws: a?.draws ?? 0,
        attempts: a?.attempts ?? 0,
        ok: a?.ok ?? 0,
        valid: a?.valid ?? 0,
        refusals: a?.refusals ?? 0,
        structural: a?.structural ?? 0,
        infra: a?.infra ?? 0,
        costUSD: a?.costUSD ?? null,
        byKind: a?.byKind ?? {},
        refusalCategories: a?.refusalCategories ?? {},
        failures: a?.failures ?? [],
        metrics: Object.fromEntries(['chrf', 'adoption', 'seedForm', 'neither', 'keepEnglishShare', 'keepEnglishDiff', 'lintTotal'].map((k) => [k, metric(k)])),
        scoreErrors: a?.scoreErrors ?? [],
        runDir: a?.runDir ? path.relative(run.root, a.runDir) : null,
      });
    }
  }
  const languages = ev.languages.map((l) => ({
    ...l,
    totals: Object.fromEntries(models.map((m) => [m, aggregate(goldens.filter((g) => g.language === l.language), m, armOf)])),
  }));
  return {
    schema: REPORT_SCHEMA,
    date,
    generatedAt,
    baseline: ev.baseline,
    candidate: ev.candidate,
    also: ev.also,
    draws: ev.draws,
    engine: {
      // Below the root or home, as such; anywhere else only its commit identifies it.
      dir: placeOf(engine.dir, { root: run.root, home: ctx.home }) ?? '<engine>',
      sha: engine.sha,
      version: engine.version,
      sdkVersions: sdk,
      consistent: ev.engines.consistent,
      builds: ev.engines.engines,
    },
    run: {
      root: run.root,
      spentUSD: run.spentUSD,
      planUSD: plan?.totalUSD ?? null,
      capUSD: plan?.capUSD ?? null,
      stopped: run.stopped ?? null,
      followUpsRun: run.followUpsRun ?? [],
      extraDraws: run.extraDraws ?? [],
    },
    verdicts: Object.fromEntries(ev.languages.map((l) => [l.language, l.verdict])),
    structure: ev.structure,
    followUpsOwed: ev.followUps,
    languages,
    sweep: ctx.sweep ?? null,
    arms: armRows,
    rules: ev.options,
  };
}

// ─── markdown ────────────────────────────────────────────────────────────────────

const f = (x, d = 2) => (x === null || x === undefined || Number.isNaN(x) ? '—' : Number(x).toFixed(d));
const usd = (x) => (x === null || x === undefined ? '—' : `$${Number(x).toFixed(2)}`);
const ms = (m) => (m ? `${f(m.mean, m.mean !== null && Math.abs(m.mean) < 2 ? 3 : 1)} ± ${f(m.sd, m.mean !== null && Math.abs(m.mean) < 2 ? 3 : 1)}` : '—');
const esc = (s) => String(s ?? '').replace(/\|/g, '\\|').replace(/\n/g, ' ');
const table = (head, rows) => [`| ${head.join(' | ')} |`, `|${head.map(() => '---').join('|')}|`, ...rows.map((r) => `| ${r.map(esc).join(' | ')} |`)].join('\n');

export function formatReport(r) {
  const L = [];
  L.push(`# ${r.candidate} vs ${r.baseline}: model-eval ${r.date}`);
  L.push('');
  if (r.run.stopped) {
    L.push(`**The run stopped before it finished (${r.run.stopped.reason}: ${r.run.stopped.detail}).** Its verdicts read what was drawn; missing data never passes.`);
    L.push('');
  }
  L.push(table(
    ['Language', 'Verdict', 'Why'],
    r.languages.map((l) => {
      const c = l.comparisons[0];
      const deciding = c.rules.filter((x) => x.outcome === l.verdict);
      const why = (deciding.length ? deciding : c.rules).map((x) => `${x.rule}: ${x.reason}`);
      if (!c.metrics.length) {
        const edition = r.arms.filter((a) => a.language === l.language).every((a) => a.kind === 'edition');
        why.push(edition ? 'no quality gate, by design: its goldens are edition pages, whose chrF is reported for progression only' : 'no quality gate');
      }
      return [l.language, `**${l.verdict}**`, why.join('; ')];
    })
  ));
  L.push('');
  L.push(`- **Engine:** action-translation ${r.engine.sha ? r.engine.sha.slice(0, 7) : '(no git sha)'}, package ${r.engine.version}, SDK ${r.engine.sdkVersions.join(', ') || '—'}${r.engine.consistent ? '' : ` (**runs from different builds: ${r.engine.builds.join('; ')}**)`}.`);
  const extra = r.run.extraDraws ?? [];
  L.push(`- **Draws:** ${r.draws} per golden × model${r.run.followUpsRun.length ? `, plus follow-ups on ${r.run.followUpsRun.map((x) => x.id).join(', ')}` : ''}${extra.length ? `; an earlier, larger run in this root left more on ${extra.map((x) => `${x.id} (${x.draws})`).join(', ')}, and every draw counts` : ''}.`);
  L.push(`- **Spent:** ${usd(r.run.spentUSD)} (plan ${usd(r.run.planUSD)}, stop ${usd(r.run.capUSD)}).`);
  if (r.also.length) L.push(`- **INFO arms:** ${r.also.join(', ')} (same rules, never deciding).`);
  L.push('');
  L.push(`**What a verdict means for the edition.** PASS: the edition follows the new default. FAIL or INCONCLUSIVE: before \`v0\` moves, the edition pins \`claude-model: ${r.baseline}\` in its workflows (and \`init -m ${r.baseline}\` for drafts), and this evidence goes to its editor.`);
  L.push('');

  const s = r.structure[r.candidate];
  L.push('## Structure (all languages)');
  L.push('');
  L.push(`Structural failures are non-infra failures other than refusals, out of draws that were not refused. Margin ${f(100 * s.margin, 1)} points on the risk difference (candidate − baseline).`);
  L.push('');
  L.push(table(
    ['Model', 'Structural failures', 'MH risk difference', 'One-sided 95% bound', 'Outcome'],
    Object.entries(r.structure).map(([m, x]) => [
      m,
      `${x.candidate.failures}/${x.candidate.n} (baseline ${x.baseline.failures}/${x.baseline.n})`,
      x.mh.rd === null ? '—' : `${f(100 * x.mh.rd, 1)} pts${x.mh.informative ? '' : ' (no events)'}`,
      x.bound === null ? '—' : `${f(100 * x.bound, 1)} pts${x.mh.informative && x.bound === x.mh.upperOneSided ? ' (MH)' : x.candidate.failures || x.baseline.failures ? ' (Newcombe)' : ' (Wilson, candidate)'}`,
      `${m === r.candidate ? x.outcome : `INFO: ${x.outcome}`}: ${x.reason}`,
    ])
  ));
  L.push('');

  for (const l of r.languages) {
    L.push(`## ${l.language}: ${l.verdict}`);
    L.push('');
    for (const c of l.comparisons) {
      const tag = c.role === 'candidate' ? '' : ` (INFO: ${c.outcome})`;
      L.push(`### ${c.model} against ${r.baseline}${tag}`);
      L.push('');
      L.push(table(['Rule', 'Outcome', 'Why'], c.rules.map((x) => [x.rule, x.outcome, x.reason])));
      L.push('');
      if (c.metrics.length) {
        L.push('Non-inferiority (worse is positive; D is the candidate − baseline mean over goldens; the bound is one-sided 95%, Welch–Satterthwaite; the margin is the baseline\'s pooled within-golden SD):');
        L.push('');
        L.push(table(
          ['Metric', 'Goldens', 'D', 'Bound', 'Margin', 'df', 'Outcome'],
          c.metrics.map((m) => [METRICS[m.metric].label, m.goldens.join(', '), f(m.d, 4), f(m.upper, 4), f(m.margin, 4), f(m.df, 1), m.outcome])
        ));
        L.push('');
      }
      const ref = c.refusals;
      L.push(`Refusals: candidate ${ref.candidate.refusals}/${ref.candidate.valid}, baseline ${ref.baseline.refusals}/${ref.baseline.valid} (Fisher one-sided p ${f(ref.pGreater, 4)}).${ref.perGolden.filter((g) => g.followUpOwed).length ? ` Follow-up owed on ${ref.perGolden.filter((g) => g.followUpOwed).map((g) => `${g.id} (to ${g.followUpDraws} draws per model)`).join(', ')}.` : ''}`);
      L.push('');
      if (c.sweep) {
        L.push(`Sweep refusals: candidate ${c.sweep.candidate.refusals}/${c.sweep.candidate.valid}, baseline ${c.sweep.baseline.refusals}/${c.sweep.baseline.valid}: ${c.sweep.outcome} (${c.sweep.reason}).`);
        L.push('');
      }
      if (c.missing.length) {
        L.push('<details><summary>Missing data (' + c.missing.length + ')</summary>');
        L.push('');
        for (const m of c.missing) L.push(`- ${m}`);
        L.push('');
        L.push('</details>');
        L.push('');
      }
    }
    const rows = r.arms.filter((a) => a.language === l.language);
    L.push('Per golden × model (mean ± SD over the successful drafts):');
    L.push('');
    L.push(table(
      ['Golden', 'Kind', 'Model', 'ok / valid', 'Refused', 'Structural', 'Infra', 'chrF', 'Adoption', 'Keep-English diff', 'Lints', 'Cost'],
      rows.map((a) => [
        a.id,
        a.kind,
        a.model,
        a.present ? `${a.ok}/${a.valid}` : 'no run',
        a.refusals,
        a.structural,
        a.infra,
        ms(a.metrics.chrf),
        ms(a.metrics.adoption),
        ms(a.metrics.keepEnglishDiff),
        ms(a.metrics.lintTotal),
        usd(a.costUSD),
      ])
    ));
    L.push('');
    const reported = l.comparisons[0].reported;
    if (reported.length) {
      L.push('Reported only, never gating:');
      L.push('');
      for (const x of reported) {
        L.push(`- ${x.id} ${METRICS[x.metric]?.label ?? x.metric} (${x.note}): candidate ${ms(x.candidate)}, baseline ${ms(x.baseline)}`);
      }
      L.push('');
    }
    const failures = rows.flatMap((a) => a.failures.map((x) => `${a.id} × ${a.model} draw ${x.draw}: ${x.kind}${x.category ? ` (${x.category})` : ''}: ${x.message ?? ''}`));
    if (failures.length) {
      L.push('<details><summary>Failed draws (' + failures.length + ')</summary>');
      L.push('');
      for (const x of failures) L.push(`- ${x}`);
      L.push('');
      L.push('</details>');
      L.push('');
    }
  }

  if (r.sweep) {
    L.push(`## Sweep (${r.sweep.language}, ${r.candidate} × 1 per lecture)`);
    L.push('');
    for (const repo of r.sweep.repos) {
      L.push(`- ${repo.repo}@${repo.sha.slice(0, 7)}: ${repo.lectures} lectures${repo.skipped.length ? `; skipped ${repo.skipped.join(', ')}` : ''}`);
    }
    const refused = r.sweep.lectures.filter((x) => x.candidate?.refusals > 0);
    L.push('');
    L.push(refused.length ? `Refused: ${refused.map((x) => `${x.id} (candidate ${x.candidate.refusals}/${x.candidate.valid}, baseline ${x.baseline ? `${x.baseline.refusals}/${x.baseline.valid}` : '—'}${x.followUpOwed ? ', follow-up owed' : ''})`).join('; ')}.` : 'No candidate refusal.');
    L.push('');
  }

  L.push('## How this was decided');
  L.push('');
  L.push('Deterministic rules only (lib/rules.mjs; DESIGN.md). hand goldens gate on chrF; post-edited goldens gate on adoption of the editor\'s corrections, and on chrF only when neither compared model wrote the seed; edition goldens report chrF only; Malayalam also gates on the keep-English difference. Any candidate refusal owes six more draws per model on that golden; a second refusal on one golden, or Fisher p < 0.05, fails the language. A golden × model with fewer than two scored drafts, infra above 10% of attempts, an unscored metric, a follow-up owed, a missing arm or runs from different engine builds make the language INCONCLUSIVE: missing data never passes.');
  L.push('');
  return L.join('\n');
}

// ─── history ─────────────────────────────────────────────────────────────────────

/**
 * One row per language × model for history/<lang>.jsonl. `previous` is the file's existing rows:
 * a row for the same report and model already there makes the new one a correction of it.
 */
export function historyRows(report, reportPath, previousByLanguage = {}) {
  const rows = {};
  for (const l of report.languages) {
    const models = [report.baseline, report.candidate, ...report.also];
    rows[l.language] = models.map((model) => {
      const t = l.totals[model];
      const cmp = l.comparisons.find((c) => c.model === model);
      const role = model === report.baseline ? 'baseline' : model === report.candidate ? 'candidate' : 'also';
      const prior = (previousByLanguage[l.language] ?? []).filter((p) => p.report === reportPath && p.model === model).pop();
      return {
        date: report.date,
        generatedAt: report.generatedAt,
        engineVersion: report.engine.version,
        engineSha: report.engine.sha,
        sdkVersion: report.engine.sdkVersions.join(',') || null,
        model,
        role,
        baseline: report.baseline,
        draws: t.draws,
        drawsPerGolden: report.draws,
        goldens: t.goldens,
        valid: t.valid,
        ok: t.ok,
        structuralFailures: t.structuralFailures,
        refusals: t.refusals,
        infra: t.infra,
        metrics: t.metrics,
        verdictVsBaseline: cmp ? cmp.outcome : null,
        costUSD: t.costUSD,
        meanCostPerDraftUSD: t.meanCostPerDraftUSD,
        meanOutputTokens: t.meanOutputTokens,
        meanThinkingTokens: t.meanThinkingTokens,
        report: reportPath,
        ...(prior ? { corrects: { report: prior.report, model: prior.model, generatedAt: prior.generatedAt } } : {}),
      };
    });
  }
  return rows;
}
