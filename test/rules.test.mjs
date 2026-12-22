import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  FAIL,
  INCONCLUSIVE,
  INFO,
  PASS,
  armProblems,
  cleanStructure,
  equalPassPower,
  evaluate,
  gatingPlan,
  metricTest,
  refusalCheck,
  structureCheck,
} from '../lib/rules.mjs';
import {
  fisherExact,
  mhRiskDifference,
  normalQuantile,
  studentTQuantile,
  welchUpperBound,
  wilson,
} from '../lib/stats.mjs';

const ENGINE = { shaFull: 'a'.repeat(40), version: '0.34.1', sdkVersion: '0.131.0' };
const B = 'claude-sonnet-5';
const C = 'claude-sonnet-5-6';

/** An arm whose ok drafts carry the given scores; draws = scores + refusals + structural. */
function arm(scores, { refusals = 0, structural = 0, infra = 0, draws, notRun = 0, ...rest } = {}) {
  const ok = scores.length;
  const valid = ok + refusals + structural;
  const attempts = valid + infra;
  return {
    present: true,
    classification: 'report',
    engine: ENGINE,
    draws: draws ?? attempts + notRun,
    completed: attempts,
    notRun,
    attempts,
    ok,
    valid,
    failed: refusals + structural,
    infra,
    infraShare: attempts ? infra / attempts : null,
    refusals,
    structural,
    costUSD: 0.1 * attempts,
    scores: scores.map((s, i) => ({ draw: i + 1, errors: [], ...s })),
    scoreErrors: [],
    ...rest,
  };
}

/** n draft scores around `mean` with a fixed spread (sd 1 for the default offsets). */
function around(metric, mean, offsets = [-1.5, -0.5, 0.5, 1.5, -1, 1]) {
  return offsets.map((d) => ({ [metric]: mean + d }));
}

const fr = (id, extra = {}) => ({ id, language: 'fr', kind: 'post-edited', seedModel: 'claude-opus-4-8', lecture: `${id}.md`, ...extra });

// ─── stats ──────────────────────────────────────────────────────────────────────

test('Student t quantiles match tables (0.95)', () => {
  const want = { 1: 6.313752, 2: 2.919986, 5: 2.015048, 10: 1.812461, 30: 1.697261 };
  for (const [df, q] of Object.entries(want)) {
    assert.ok(Math.abs(studentTQuantile(0.95, Number(df)) - q) < 1e-6, `df ${df}`);
  }
  assert.ok(Math.abs(studentTQuantile(0.95, Infinity) - 1.644854) < 1e-6);
  assert.ok(Math.abs(normalQuantile(0.975) - 1.959964) < 1e-6);
  assert.ok(Math.abs(studentTQuantile(0.05, 5) + 2.015048) < 1e-6);
});

test('Welch bound by hand: x=[1,2,3], y=[2,2,3,4]', () => {
  const w = welchUpperBound([{ x: [1, 2, 3], y: [2, 2, 3, 4] }]);
  assert.equal(w.d, -0.75);
  assert.ok(Math.abs(w.se - 0.75) < 1e-12);
  assert.ok(Math.abs(w.df - 4.330693) < 1e-6);
  assert.ok(Math.abs(w.upper - (-0.75 + studentTQuantile(0.95, w.df) * 0.75)) < 1e-12);
  assert.deepEqual(welchUpperBound([{ x: [1], y: [2, 3] }]).short, [0]);
});

test('copied stats agree with the engine self-test vectors', () => {
  assert.ok(Math.abs(wilson(1, 12).hi - 0.3538799137) < 1e-9);
  assert.ok(Math.abs(fisherExact(15, 129, 5, 139).greater - 0.0173015079) < 1e-9);
  const t = [[[3, 9], [1, 11]], [[2, 10], [0, 12]]];
  assert.ok(Math.abs(mhRiskDifference(t).upperOneSided - 0.3173410358) < 1e-9);
});

// ─── gating ─────────────────────────────────────────────────────────────────────

test('bias gating: post-edited chrF gates only when neither model wrote the seed', () => {
  const g = { id: 'ml-x', language: 'ml', kind: 'post-edited', seedModel: B };
  const p = gatingPlan(g, { baseline: B, candidate: C });
  assert.deepEqual(p.gates, ['adoption', 'keepEnglishDiff']);
  assert.match(p.reported.find((r) => r.metric === 'chrf').note, /biased toward claude-sonnet-5/);
  const q = gatingPlan(fr('fr-x'), { baseline: B, candidate: C });
  assert.deepEqual(q.gates, ['adoption', 'chrf']);
  const opus = gatingPlan(fr('fr-x'), { baseline: B, candidate: 'claude-opus-4-8' });
  assert.deepEqual(opus.gates, ['adoption']);
  assert.deepEqual(gatingPlan({ id: 'ml-h', language: 'ml', kind: 'hand' }, { baseline: B, candidate: C }).gates, ['chrf', 'keepEnglishDiff']);
  assert.deepEqual(gatingPlan({ id: 'fa-e', language: 'fa', kind: 'edition' }, { baseline: B, candidate: C }).gates, []);
});

// ─── non-inferiority ────────────────────────────────────────────────────────────

test('equal arms → PASS', () => {
  const strata = ['a', 'b', 'c'].map((id) => ({ id, candidate: around('x', 80).map((s) => s.x), baseline: around('x', 80).map((s) => s.x) }));
  const r = metricTest('chrf', strata);
  assert.equal(r.outcome, PASS, r.reason);
  assert.equal(r.d, 0);
  assert.ok(Math.abs(r.margin - Math.sqrt(1.4)) < 1e-9); // pooled sd of the six offsets
});

test('two margins worse → FAIL (both directions of metric)', () => {
  const strata = ['a', 'b'].map((id) => ({ id, candidate: around('x', 78).map((s) => s.x), baseline: around('x', 80).map((s) => s.x) }));
  // margin = pooled baseline sd ≈ 1.095; 2 points worse ≈ 1.8 margins, so make it 2.2 points
  const worse = ['a', 'b'].map((id) => ({ id, candidate: around('x', 80 - 2.2).map((s) => s.x), baseline: around('x', 80).map((s) => s.x) }));
  assert.equal(metricTest('chrf', worse).outcome, FAIL);
  assert.equal(metricTest('adoption', strata).outcome, FAIL);
  const ke = ['a'].map((id) => ({ id, candidate: around('x', 0.3).map((s) => s.x), baseline: around('x', 0.3 - 2.2).map((s) => s.x) }));
  assert.equal(metricTest('keepEnglishDiff', ke).outcome, FAIL); // lower is better
});

test('slightly worse with noise → INCONCLUSIVE; a short stratum → INCONCLUSIVE', () => {
  const noisy = [{ id: 'a', candidate: [79.5, 80.2], baseline: [80, 81, 79, 80.5] }];
  assert.equal(metricTest('chrf', noisy).outcome, INCONCLUSIVE);
  const short = [{ id: 'a', candidate: [80], baseline: [80, 81] }];
  const r = metricTest('chrf', short);
  assert.equal(r.outcome, INCONCLUSIVE);
  assert.equal(r.upper, null);
});

test('one golden is enough (the ml hand golden), given the draws', () => {
  // At 6 draws a single golden cannot pass even an identical arm: t(10) · √(2/6) = 1.046 margins.
  const six = around('x', 80).map((s) => s.x);
  const r6 = metricTest('chrf', [{ id: 'ml-h', candidate: six, baseline: six }]);
  assert.equal(r6.outcome, INCONCLUSIVE);
  assert.ok(r6.upper > r6.margin);
  const twelve = around('x', 80, [-1.5, -0.5, 0.5, 1.5, -1, 1, -1.5, -0.5, 0.5, 1.5, -1, 1]).map((s) => s.x);
  const r12 = metricTest('chrf', [{ id: 'ml-h', candidate: twelve, baseline: twelve }]);
  assert.equal(r12.outcome, PASS);
  assert.equal(r12.goldens.length, 1);
});

test('a zero margin is INCONCLUSIVE unless the estimate already fails', () => {
  assert.equal(metricTest('chrf', [{ id: 'a', candidate: [80, 80], baseline: [80, 80] }]).outcome, INCONCLUSIVE);
  assert.equal(metricTest('chrf', [{ id: 'a', candidate: [70, 71], baseline: [80, 80] }]).outcome, FAIL);
});

test('the manifest multiplier scales the margin', () => {
  const strata = [{ id: 'a', candidate: around('x', 79).map((s) => s.x), baseline: around('x', 80).map((s) => s.x) }];
  assert.equal(metricTest('chrf', strata, { marginMultiplier: 0.5 }).outcome, FAIL);
  assert.equal(metricTest('chrf', strata, { marginMultiplier: 3 }).outcome, PASS);
});

// ─── refusals ───────────────────────────────────────────────────────────────────

test('a refusal → follow-up owed, then cleared by draws + 6 per model', () => {
  const owed = refusalCheck([{ id: 'g', candidate: arm(around('chrf', 80, [0, 1, 2, 3, 4]), { refusals: 1 }), baseline: arm(around('chrf', 80)) }], { draws: 6 });
  assert.equal(owed.outcome, INCONCLUSIVE);
  assert.equal(owed.perGolden[0].followUpOwed, true);
  assert.equal(owed.perGolden[0].followUpDraws, 12);
  const done = refusalCheck(
    [{ id: 'g', candidate: arm(around('chrf', 80, Array(11).fill(0)), { refusals: 1 }), baseline: arm(around('chrf', 80, Array(12).fill(0))) }],
    { draws: 6 }
  );
  assert.equal(done.outcome, PASS, done.reason);
  assert.equal(done.perGolden[0].followUpOwed, false);
});

test('a second candidate refusal on one golden → FAIL; Fisher p < 0.05 → FAIL', () => {
  const again = refusalCheck([{ id: 'g', candidate: arm(around('chrf', 80, Array(10).fill(0)), { refusals: 2 }), baseline: arm(around('chrf', 80, Array(12).fill(0))) }], { draws: 6 });
  assert.equal(again.outcome, FAIL);
  // one refusal on each of 5 goldens of 6 draws, none for the baseline: 5/30 vs 0/30, p ≈ 0.026
  const rows = ['a', 'b', 'c', 'd', 'e'].map((id) => ({
    id,
    candidate: arm(around('chrf', 80, [0, 0, 0, 0, 0]), { refusals: 1 }),
    baseline: arm(around('chrf', 80)),
  }));
  const r = refusalCheck(rows, { draws: 6 });
  assert.equal(r.outcome, FAIL);
  assert.ok(r.pGreater < 0.05);
});

test('INFO arms owe no follow-up', () => {
  const r = refusalCheck([{ id: 'g', candidate: arm(around('chrf', 80, [0, 1]), { refusals: 1 }), baseline: arm(around('chrf', 80)) }], { draws: 6, owe: false });
  assert.equal(r.perGolden[0].followUpOwed, false);
});

// ─── structure ──────────────────────────────────────────────────────────────────

test('structure: no failures on 108 drafts each → PASS by the Wilson bound', () => {
  const rows = Array.from({ length: 18 }, (_, i) => ({ id: `g${i}`, candidate: arm(around('chrf', 80)), baseline: arm(around('chrf', 80)) }));
  const r = structureCheck(rows);
  assert.equal(r.outcome, PASS, r.reason);
  assert.equal(r.mh.informative, false);
  assert.ok(r.bound < 0.065);
});

test('structure: few draws → INCONCLUSIVE; many candidate failures → FAIL; refusals excluded', () => {
  const few = structureCheck([{ id: 'g', candidate: arm(around('chrf', 80, [0, 0])), baseline: arm(around('chrf', 80, [0, 0])) }]);
  assert.equal(few.outcome, INCONCLUSIVE);
  const rows = Array.from({ length: 6 }, (_, i) => ({ id: `g${i}`, candidate: arm(around('chrf', 80, [0, 0, 0, 0]), { structural: 2 }), baseline: arm(around('chrf', 80)) }));
  assert.equal(structureCheck(rows).outcome, FAIL);
  const refusalsOnly = Array.from({ length: 18 }, (_, i) => ({ id: `g${i}`, candidate: arm(around('chrf', 80), { refusals: 1 }), baseline: arm(around('chrf', 80)) }));
  const s = structureCheck(refusalsOnly);
  assert.equal(s.candidate.failures, 0);
  assert.equal(s.candidate.n, 108);
});

// ─── missing data ───────────────────────────────────────────────────────────────

test('armProblems: missing arm, infra, unfinished, unscored, too few', () => {
  assert.deepEqual(armProblems(undefined), ['no run (missing arm)']);
  assert.match(armProblems(arm(around('chrf', 80), { infra: 2 }))[0], /infra failures/);
  assert.match(armProblems(arm(around('chrf', 80), { notRun: 1 }))[0], /never finished/);
  const unscored = arm([{ chrf: 80 }, { chrf: null, errors: ['unreadable draft'] }, { chrf: 81 }]);
  assert.match(armProblems(unscored, ['chrf']).join(' | '), /chrF unscored on 1 draft\(s\): unreadable draft/);
  assert.match(armProblems(arm([{ chrf: 80 }]), ['chrf']).join(' | '), /fewer than 2/);
  assert.deepEqual(armProblems(arm(around('chrf', 80)), ['chrf']), []);
  // With no gating metric (an edition page), two valid draws suffice; structure judges failures.
  assert.deepEqual(armProblems(arm([{ chrf: 80 }], { structural: 1 }), []), []);
  assert.deepEqual(armProblems(arm([{ chrf: 80 }]), []), ['1 valid draws (fewer than 2)']);
});

// ─── evaluate ───────────────────────────────────────────────────────────────────

function frRun(candMean, extra = {}) {
  const goldens = ['fr-a', 'fr-b'].map((id) => fr(id));
  const arms = {};
  for (const g of goldens) {
    arms[g.id] = {
      [B]: arm(around('chrf', 80).map((s, i) => ({ ...s, adoption: 0.5 + 0.01 * i }))),
      [C]: arm(around('chrf', candMean).map((s, i) => ({ ...s, adoption: 0.5 + 0.01 * i })), extra[g.id] ?? {}),
    };
  }
  return { goldens, arms };
}

test('evaluate: equal arms → PASS, with structure pooled', () => {
  // Structure needs enough drafts to bound: 18 more goldens' worth in another language.
  const { goldens, arms } = frRun(80);
  const zh = Array.from({ length: 16 }, (_, i) => ({ id: `zh-cn-${i}`, language: 'zh-cn', kind: 'edition', lecture: `${i}.md` }));
  for (const g of zh) arms[g.id] = { [B]: arm(around('chrf', 70)), [C]: arm(around('chrf', 70)) };
  const r = evaluate({ goldens: [...goldens, ...zh], baseline: B, candidate: C, draws: 6, arms });
  const frl = r.languages.find((l) => l.language === 'fr');
  assert.equal(frl.verdict, PASS, JSON.stringify(frl.comparisons[0].rules));
  assert.equal(r.languages.find((l) => l.language === 'zh-cn').verdict, PASS);
  assert.equal(r.structure[C].outcome, PASS);
  assert.equal(r.engines.consistent, true);
});

test('evaluate: chrF 2 margins worse → FAIL', () => {
  const { goldens, arms } = frRun(77.5);
  const r = evaluate({ goldens, baseline: B, candidate: C, draws: 6, arms });
  const cmp = r.languages[0].comparisons[0];
  assert.equal(r.languages[0].verdict, FAIL);
  assert.equal(cmp.metrics.find((m) => m.metric === 'chrf').outcome, FAIL);
  assert.equal(cmp.metrics.find((m) => m.metric === 'adoption').outcome, PASS);
});

test('evaluate: a missing arm → INCONCLUSIVE, never PASS', () => {
  const { goldens, arms } = frRun(80);
  delete arms['fr-b'][C];
  const r = evaluate({ goldens, baseline: B, candidate: C, draws: 6, arms });
  assert.equal(r.languages[0].verdict, INCONCLUSIVE);
  assert.ok(r.languages[0].comparisons[0].missing.some((m) => /fr-b × claude-sonnet-5-6: no run/.test(m)));
});

test('evaluate: a candidate refusal → follow-up owed and listed', () => {
  const { goldens, arms } = frRun(80, { 'fr-a': { refusals: 1 } });
  const r = evaluate({ goldens, baseline: B, candidate: C, draws: 6, arms });
  assert.equal(r.languages[0].verdict, INCONCLUSIVE);
  assert.deepEqual(r.followUps, [{ id: 'fr-a', language: 'fr', draws: 12, models: [B, C] }]);
});

test('evaluate: a FAIL on complete data outranks missing data', () => {
  const { goldens, arms } = frRun(77.5);
  arms['fr-a'][B].infra = 3;
  arms['fr-a'][B].attempts += 3;
  arms['fr-a'][B].infraShare = 3 / arms['fr-a'][B].attempts;
  const r = evaluate({ goldens, baseline: B, candidate: C, draws: 6, arms });
  assert.equal(r.languages[0].verdict, FAIL);
});

test('evaluate: engines that differ across arms → INCONCLUSIVE', () => {
  const { goldens, arms } = frRun(80);
  arms['fr-a'][C].engine = { ...ENGINE, shaFull: 'b'.repeat(40) };
  const r = evaluate({ goldens, baseline: B, candidate: C, draws: 6, arms });
  assert.equal(r.engines.consistent, false);
  assert.equal(r.languages[0].verdict, INCONCLUSIVE);
});

test('evaluate: --also arms are INFO and owe nothing', () => {
  const { goldens, arms } = frRun(80);
  const O = 'claude-opus-5-6';
  for (const g of goldens) arms[g.id][O] = arm(around('chrf', 60).map((s) => ({ ...s, adoption: 0.1 })), { refusals: 1 });
  const r = evaluate({ goldens, baseline: B, candidate: C, also: [O], draws: 6, arms });
  const info = r.languages[0].comparisons.find((c) => c.model === O);
  assert.equal(info.verdict, INFO);
  assert.equal(info.outcome, FAIL);
  assert.equal(r.followUps.length, 0);
});

test('evaluate: sweep refusals apply to their language', () => {
  const goldens = [{ id: 'zh-cn-a', language: 'zh-cn', kind: 'edition', lecture: 'a.md' }];
  const arms = { 'zh-cn-a': { [B]: arm(around('chrf', 70)), [C]: arm(around('chrf', 70)) } };
  const sweep = {
    language: 'zh-cn',
    lectures: [
      { id: 'repo/x.md', candidate: arm([], { refusals: 1 }), baseline: undefined, followedUp: false },
      { id: 'repo/y.md', candidate: arm([{}]), baseline: undefined, followedUp: true },
    ],
  };
  const r = evaluate({ goldens, baseline: B, candidate: C, draws: 6, arms, sweep });
  const cmp = r.languages[0].comparisons[0];
  assert.equal(cmp.sweep.outcome, INCONCLUSIVE);
  assert.match(cmp.sweep.reason, /repo\/x\.md/);

  // A sweep lecture the candidate never drew is missing data, not a clean lecture.
  sweep.lectures = [{ id: 'repo/z.md', candidate: { present: false }, baseline: undefined, followedUp: true }];
  const gap = evaluate({ goldens, baseline: B, candidate: C, draws: 6, arms, sweep }).languages[0];
  assert.equal(gap.comparisons[0].sweep.outcome, PASS);
  assert.equal(gap.verdict, INCONCLUSIVE);
  assert.deepEqual(gap.comparisons[0].missing, [`sweep repo/z.md × ${C}: no valid draw`]);
});

test('cleanStructure: a clean run needs 39 candidate drafts to bound structure below 6.5 points', () => {
  const c = cleanStructure(36);
  assert.equal(c.needed, 39);
  assert.ok(c.bound > 0.065);
  assert.ok(cleanStructure(39).bound < 0.065);
  assert.ok(cleanStructure(108).bound < 0.025);
  // It is the bound structureCheck falls back to when neither arm has a structural failure.
  const clean = { present: true, draws: 6, valid: 6, ok: 6, refusals: 0, structural: 0, infra: 0, attempts: 6 };
  const rows = (n) => Array.from({ length: n }, (_, i) => ({ id: `g${i}`, candidate: clean, baseline: clean }));
  assert.equal(structureCheck(rows(6)).outcome, INCONCLUSIVE);
  assert.equal(structureCheck(rows(7)).outcome, PASS);
  assert.equal(structureCheck(rows(7)).bound, cleanStructure(42).bound);
});

test('equalPassPower: one golden at 6 draws is a coin toss; six goldens are not', () => {
  const one = equalPassPower(6, 1);
  assert.ok(one > 0.4 && one < 0.5, String(one));
  assert.ok(equalPassPower(14, 1) > 0.8);
  assert.ok(equalPassPower(6, 6) > 0.99);
  assert.equal(equalPassPower(1, 6), 0);
});
