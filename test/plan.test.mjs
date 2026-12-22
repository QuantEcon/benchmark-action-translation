import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { REPO_ROOT, goldensOf, loadManifest } from '../lib/manifest.mjs';
import { ASSUMPTIONS, buildPlan, draftEstimate, formatPlan } from '../lib/plan.mjs';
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
