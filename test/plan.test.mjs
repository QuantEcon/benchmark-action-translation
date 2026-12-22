import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { REPO_ROOT, goldensOf, loadManifest } from '../lib/manifest.mjs';
import { ASSUMPTIONS, PlanError, billedRunProblems, buildPlan, cellUSD, draftEstimate, formatPlan } from '../lib/plan.mjs';
import { loadEngine } from '../lib/engine.mjs';

const BIN = path.join(REPO_ROOT, 'bin', 'model-eval.mjs');
const STUB = path.join(REPO_ROOT, 'test', 'fixtures', 'engine-stub');
const manifest = loadManifest();
const goldens = goldensOf(manifest);

function cli(args, env = {}) {
  return spawnSync(process.execPath, [BIN, ...args], { encoding: 'utf8', env: { ...process.env, ...env } });
}

test('with one cache write per cell, the plan reproduces DESIGN.md: $36, $24 / $47 / $70, +$47 for Opus', async () => {
  const engine = await loadEngine(STUB);
  const a = { ...ASSUMPTIONS, parallel: 1 }; // the design's cost model: only a cell's first draft writes
  const plan = (draws, also = []) => buildPlan({ engine, goldens, baseline: 'claude-sonnet-5', candidate: 'claude-sonnet-5-5', also, draws, a });
  const six = plan(6);
  assert.equal(six.drafts, 216);
  assert.equal(Math.round(six.totalUSD), 36);
  const sub = Object.fromEntries(six.languages.map((l) => [l.language, Math.round(10 * l.usd) / 10]));
  assert.deepEqual(sub, { ml: 13.4, fr: 10.1, 'zh-cn': 5.2, fa: 7 });
  assert.deepEqual([4, 8, 12].map((d) => Math.round(plan(d).totalUSD)), [24, 47, 70]);
  assert.equal(Math.round(plan(6, ['claude-opus-5-5']).alsoUSD), 47);
  assert.equal(Math.round(six.worstUSD), 149);
  assert.equal(six.capUSD, 1.5 * six.totalUSD);
});

test('the plan prices every draw of a cell first batch (rate-check --parallel 6) as a cache write', async () => {
  const engine = await loadEngine(STUB);
  const plan = (draws) => buildPlan({ engine, goldens, baseline: 'claude-sonnet-5', candidate: 'claude-sonnet-5-5', draws });
  const six = plan(6);
  assert.equal(six.totalUSD.toFixed(2), '41.56');
  const g = goldens.find((x) => x.id === 'fr-names');
  const w = draftEstimate(engine, 'claude-sonnet-5', 'fr', g.source.bytes, { write: true });
  const r = draftEstimate(engine, 'claude-sonnet-5', 'fr', g.source.bytes);
  const row = (p) => p.rows.find((x) => x.id === 'fr-names' && x.model === 'claude-sonnet-5');
  assert.ok(Math.abs(row(six).usd - 6 * w.usd) < 1e-12, 'all 6 draws write');
  assert.ok(Math.abs(row(plan(8)).usd - (6 * w.usd + 2 * r.usd)) < 1e-12, 'draws 7 and 8 read');
});

test('a sweep follow-up is priced as a golden follow-up is: its first batch writes, the draws after it read', async () => {
  const engine = await loadEngine(STUB);
  const a = { ...ASSUMPTIONS, parallel: 2 }; // fewer than the 6 follow-up draws, so the two differ
  const B = 'claude-sonnet-5';
  const C = 'claude-sonnet-5-5';
  const sweep = [{ repo: 'o/r', sha: 'a'.repeat(40), lectures: [{ path: 'lectures/l.md', bytes: 10000 }], skipped: [] }];
  const plan = buildPlan({ engine, goldens, baseline: B, candidate: C, draws: 6, sweep, a });
  const w = draftEstimate(engine, B, 'zh-cn', 10000, { write: true, a });
  const r = draftEstimate(engine, B, 'zh-cn', 10000, { a });
  assert.ok(Math.abs(cellUSD(engine, B, 'zh-cn', 10000, 6, { a }) - (2 * w.usd + 4 * r.usd)) < 1e-12);
  const expected = cellUSD(engine, B, 'zh-cn', 10000, 6, { a }) + cellUSD(engine, C, 'zh-cn', 10000, 6, { a });
  assert.ok(Math.abs(plan.sweep.followUpUSD.min - expected) < 1e-12, `${plan.sweep.followUpUSD.min} against ${expected}`);
  const g = goldens.find((x) => x.language === 'zh-cn');
  const goldenFollowUp = plan.languages.find((l) => l.language === 'zh-cn').followUpUSD.find((f) => f.id === g.id).usd;
  const sameRule = cellUSD(engine, B, 'zh-cn', g.source.bytes, 6, { a }) + cellUSD(engine, C, 'zh-cn', g.source.bytes, 6, { a });
  assert.ok(Math.abs(goldenFollowUp - sameRule) < 1e-12);
});

test('an always-thinking model gets the unmeasured thinking allowance; an unknown model is unpriced', async () => {
  const engine = await loadEngine(STUB);
  const opus = draftEstimate(engine, 'claude-opus-5-5', 'fr', 10000);
  const sonnet = draftEstimate(engine, 'claude-sonnet-5', 'fr', 10000);
  assert.equal(opus.thinking, 2000);
  assert.equal(sonnet.thinking, 0);
  assert.equal(opus.output, Math.round(0.566 * 10000 * 1.2));
  const plan = buildPlan({ engine, goldens, baseline: 'claude-sonnet-5', candidate: 'claude-unknown-9', draws: 6 });
  assert.deepEqual(plan.unpriced, ['claude-unknown-9']);
  assert.equal(plan.totalUSD, null);
  assert.match(formatPlan(plan), /UNPRICED\s+claude-unknown-9/);
  assert.throws(() => draftEstimate(engine, 'claude-sonnet-5', 'xx', 100), /no cost assumption for language xx/);
});

test('a price field that is missing, not a number or negative leaves the model unpriced: no NaN estimate, no NaN stop', async () => {
  const stub = await loadEngine(STUB);
  const C = 'claude-sonnet-5-5';
  const broken = (fields) => ({ ...stub, priceFor: (m) => (m === C ? { ...stub.priceFor(m), ...fields } : stub.priceFor(m)) });
  const cases = [
    [{ cacheWrite5m: undefined }, /^claude-sonnet-5-5: the engine's price has no usable cacheWrite5m \(missing\)$/],
    [{ out: '10' }, /out \("10"\)/],
    [{ cacheRead: NaN, in: -1 }, /in \(-1\), cacheRead \(NaN\)/],
  ];
  for (const [fields, named] of cases) {
    const plan = buildPlan({ engine: broken(fields), goldens, baseline: 'claude-sonnet-5', candidate: C, draws: 6 });
    assert.deepEqual(plan.unpriced, [C]);
    assert.equal(plan.totalUSD, null);
    assert.equal(plan.worstUSD, null);
    assert.equal(plan.capUSD, null);
    assert.ok(plan.rows.every((r) => r.usd === null || Number.isFinite(r.usd)), 'no NaN in the rows');
    const problems = billedRunProblems(plan);
    assert.match(problems[0], named);
    assert.match(problems.at(-1), /^the cost stop is unset, not a finite, positive amount/);
    assert.doesNotMatch(formatPlan(plan).replace(/NO USABLE PRICE: .*$/m, ''), /NaN/, 'no NaN figure (the problem may name one)');
  }
  // --max-cost gives the stop, but a model with no usable price is still refused.
  const capped = buildPlan({ engine: broken({ cacheWrite5m: undefined }), goldens, baseline: 'claude-sonnet-5', candidate: C, draws: 6, maxCost: 50 });
  assert.deepEqual(billedRunProblems(capped).length, 1);
  const fine = buildPlan({ engine: stub, goldens, baseline: 'claude-sonnet-5', candidate: C, draws: 6 });
  assert.deepEqual(billedRunProblems(fine), []);
  assert.deepEqual(billedRunProblems({ ...fine, capUSD: NaN }), ['the cost stop is NaN, not a finite, positive amount, so it could never fire']);
  for (const maxCost of [NaN, Infinity, 0, -5]) {
    assert.throws(() => buildPlan({ engine: stub, goldens, baseline: 'claude-sonnet-5', candidate: C, draws: 6, maxCost }), PlanError, String(maxCost));
  }
});

test('model-eval refuses --yes when a price field is unusable, and says which; the plan prints no NaN', (t) => {
  // A copy of the stub engine whose Sonnet price has lost cacheWrite5m, as a renamed field would.
  const dir = mkdtempSync(path.join(tmpdir(), 'model-eval-price-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const engine = path.join(dir, 'engine');
  cpSync(STUB, engine, { recursive: true });
  const pricing = path.join(engine, 'dist', 'model-pricing.js');
  const text = readFileSync(pricing, 'utf8');
  writeFileSync(pricing, text.replace('cacheWrite5m: 2.5, ', ''));
  assert.notEqual(readFileSync(pricing, 'utf8'), text, 'the stub price was changed');
  const base = ['--engine', engine, '--baseline', 'claude-sonnet-5', '--candidate', 'claude-opus-5-5', '--languages', 'fr'];
  const plan = cli([...base, '--plan']);
  assert.equal(plan.status, 0, plan.stderr);
  assert.doesNotMatch(plan.stdout, /NaN/);
  assert.match(plan.stdout, /claude-sonnet-5\s+NO USABLE PRICE: the engine's price has no usable cacheWrite5m \(missing\)/);
  assert.match(plan.stdout, /stop\s+the run stops at UNPRICED/);
  const yes = cli([...base, '--yes', '--root', path.join(dir, 'root')], { ANTHROPIC_API_KEY: 'sk-ant-test-not-a-key' });
  assert.equal(yes.status, 2, yes.stderr);
  assert.match(yes.stderr, /the cost stop cannot work, so the run is refused/);
  assert.match(yes.stderr, /claude-sonnet-5: the engine's price has no usable cacheWrite5m \(missing\)/);
});

test('model-eval refuses a --max-cost that is not a finite, positive amount', () => {
  const base = ['--engine', STUB, '--baseline', 'claude-sonnet-5', '--candidate', 'claude-sonnet-5-5', '--languages', 'fr', '--plan'];
  for (const v of ['Infinity', '1e999', 'NaN', '0', '-3', 'ten']) {
    const r = cli([...base, '--max-cost', v]);
    assert.equal(r.status, 2, `${v}: ${r.stdout}`);
    assert.match(r.stderr, /--max-cost must be a finite, positive number of dollars/, v);
    assert.match(r.stderr, /usage: model-eval\.mjs/, `${v}: refused as usage, before the engine loads`);
    assert.doesNotMatch(r.stdout, /model-eval plan/, `${v}: no plan printed`);
  }
  assert.match(cli([...base, '--max-cost', '12.5']).stdout, /stop\s+the run stops at \$12\.50 \(--max-cost\)/);
});

test('model-eval --plan on the real manifest exits 0 and lists every golden × model', () => {
  const r = cli(['--engine', STUB, '--baseline', 'claude-sonnet-5', '--candidate', 'claude-sonnet-5-5', '--also', 'claude-opus-5-5', '--plan']);
  assert.equal(r.status, 0, r.stderr);
  const lines = r.stdout.split('\n');
  for (const g of goldens) {
    const i = lines.findIndex((l) => l.trimStart().startsWith(`${g.id} `));
    assert.ok(i >= 0, `${g.id} is listed`);
    assert.match(lines[i], /claude-sonnet-5 /);
    assert.match(lines[i + 1], /claude-sonnet-5-5 /);
    assert.match(lines[i + 2], /claude-opus-5-5 /);
  }
  assert.match(r.stdout, /total\s+\$95\.76/);
  assert.match(r.stdout, /stop\s+the run stops at \$1\d\d\.\d\d \(1\.5× the total/);
  assert.match(r.stdout, /always thinks: \+2,000 thinking tokens a draft \(UNMEASURED\)/);
  assert.match(r.stdout, /sweep\s+not planned/);
  assert.match(r.stdout, /power: chrF gates on 1 golden; an equal candidate passes ~47%/);
  assert.match(r.stdout, /structure\s+108 candidate drafts: with no structural failure the bound is 2\.4 pts \(margin 6\.5\)\n/);
  const one = cli(['--engine', STUB, '--baseline', 'claude-sonnet-5', '--candidate', 'claude-sonnet-5-5', '--languages', 'ml', '--plan']);
  assert.match(one.stdout, /36 candidate drafts: .* 7\.0 pts .*too few to PASS; a clean run needs 39/);
});

test('model-eval refuses bad usage with exit 2, and --yes without a key', () => {
  const base = ['--engine', STUB, '--baseline', 'claude-sonnet-5', '--candidate', 'claude-sonnet-5-5'];
  assert.equal(cli(base).status, 2); // neither --plan nor --yes
  assert.equal(cli([...base, '--plan', '--draws', '1']).status, 2);
  assert.equal(cli([...base, '--plan', '--languages', 'xx']).status, 2);
  assert.equal(cli([...base, '--plan', '--root', path.join(REPO_ROOT, '.eval')]).status, 2);
  assert.equal(cli(['--engine', STUB, '--baseline', 'claude-sonnet-5', '--candidate', 'claude-sonnet-5', '--plan']).status, 2);
  const sweep = cli([...base, '--plan', '--languages', 'ml', '--sweep', 'lecture-python-programming']);
  assert.equal(sweep.status, 2); // before any request to GitHub
  assert.match(sweep.stderr, /--languages must include zh-cn/);
  const dir = mkdtempSync(path.join(tmpdir(), 'model-eval-'));
  try {
    const r = cli([...base, '--yes', '--root', dir], { ANTHROPIC_API_KEY: '' });
    assert.equal(r.status, 2);
    assert.match(r.stderr, /--yes needs ANTHROPIC_API_KEY/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('model-eval --plan against a real engine (MODEL_EVAL_ENGINE)', { skip: !process.env.MODEL_EVAL_ENGINE && 'set MODEL_EVAL_ENGINE to a built action-translation checkout' }, () => {
  const r = cli(['--engine', process.env.MODEL_EVAL_ENGINE, '--baseline', 'claude-sonnet-5', '--candidate', 'claude-sonnet-5-6', '--plan']);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /claude-sonnet-5-6\s+\$2 in \/ \$10 out \/ \$0\.1 cache read/);
  assert.match(r.stdout, /adaptive\/low · always thinks/);
  assert.match(r.stdout, /total\s+\$\d+\.\d\d/);
});
