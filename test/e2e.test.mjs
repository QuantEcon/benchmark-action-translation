// End to end through the real engine, against a fake Messages API: model-eval → rate-check.sh →
// `translate init --report-json` → the SDK → test/support/fake-messages-api.mjs, preloaded into
// every Node process with NODE_OPTIONS. No request leaves the machine: the stub refuses anything
// it does not fake, and the key is a dummy. Needs a built engine checkout:
//
//   MODEL_EVAL_ENGINE=/path/to/action-translation npm run test:e2e
//
// MODEL_EVAL_E2E_KEEP=1 keeps each test's directory (runs, report, history) and names it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { stringify } from 'yaml';
import { REPO_ROOT } from '../lib/manifest.mjs';
import { pseudoTranslate } from './support/pseudo-translate.mjs';

const ENGINE = process.env.MODEL_EVAL_ENGINE;
const BIN = path.join(REPO_ROOT, 'bin', 'model-eval.mjs');
const STUB = path.join(REPO_ROOT, 'test', 'support', 'fake-messages-api.mjs');
const B = 'claude-sonnet-5';
const C = 'claude-sonnet-5-6';
const SHA = (n) => n.repeat(40).slice(0, 40);
const skip = !ENGINE && 'set MODEL_EVAL_ENGINE to a built action-translation checkout';

const FRONT = `---
jupytext:
  text_representation:
    extension: .md
    format_name: myst
kernelspec:
  display_name: Python 3
  language: python
  name: python3
---
`;

const LECTURE = `${FRONT}
(x_top)=
# A Small Lecture

(x_overview)=
## Overview

This lecture shows how small examples teach the main ideas of programming in Python.

We use plain words so that every reader can follow the steps from start to end.

\`\`\`{code-cell} python3
import numpy as np
x = np.linspace(0, 1, 5)
\`\`\`

The function returns the sum of the values, which we print below.

$$
\\int_0^1 x \\, dx = \\frac{1}{2}
$$

\`\`\`{note}
Notes hold extra advice that a careful reader may want to keep in mind.
\`\`\`

## Exercises

\`\`\`{exercise-start}
:label: x_ex1
\`\`\`

Write a function that adds two numbers and returns the result to the caller.

\`\`\`{exercise-end}
\`\`\`

\`\`\`{solution-start} x_ex1
:class: dropdown
\`\`\`

Here is one solution that works for any pair of numbers.

\`\`\`{code-cell} python3
def add(a, b):
    return a + b
\`\`\`

\`\`\`{solution-end}
\`\`\`
`;

const SWEEP_LECTURE = (n) => `${FRONT}
# Sweep Lecture ${n}

Every lecture in the source repository is drawn once in Chinese.

\`\`\`{code-cell} python3
print(${n})
\`\`\`
`;

const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');

/** Write the served files, the routes the stub answers, and a manifest pinning them. */
function fixtures(dir) {
  const served = path.join(dir, 'served');
  mkdirSync(served, { recursive: true });
  const routes = {};
  const pin = (repo, sha, p, text) => {
    const file = path.join(served, `${repo.replace('/', '__')}__${p.replace(/\//g, '__')}`);
    writeFileSync(file, text);
    routes[`https://raw.githubusercontent.com/${repo}/${sha}/${p}`] = { file };
    const buf = Buffer.from(text);
    return { repo, sha, path: p, sha256: sha256(buf), bytes: buf.length };
  };
  const repo = 'fake-owner/goldens';
  const languages = {};
  const spec = {
    ml: { name: 'Malayalam', localize: 'none', verbatimDirectives: true, kind: 'post-edited', seedModel: B },
    fr: { name: 'French', localize: 'default', verbatimDirectives: false, kind: 'post-edited', seedModel: 'claude-opus-4-8' },
    'zh-cn': { name: 'Chinese', localize: 'default', verbatimDirectives: false, kind: 'edition' },
    fa: { name: 'Persian', localize: 'default', verbatimDirectives: false, kind: 'edition' },
  };
  for (const [lang, s] of Object.entries(spec)) {
    const g = { id: `${lang}-x`, lecture: 'x.md', kind: s.kind };
    if (s.seedModel) g.seedModel = s.seedModel;
    g.source = pin(repo, SHA('1'), `${lang}/source/x.md`, LECTURE);
    const gold = pseudoTranslate(LECTURE, lang, 'the-editor', 0);
    if (s.kind === 'post-edited') {
      g.seed = pin(repo, SHA('2'), `${lang}/seed/x.md`, pseudoTranslate(LECTURE, lang, s.seedModel, 0));
    }
    g.gold = pin(repo, SHA('3'), `${lang}/gold/x.md`, gold);
    if (lang === 'ml') {
      // The editor's text before our normalisation, which added the full stop after "Python".
      g.editorOnly = pin(repo, SHA('4'), `${lang}/editorOnly/x.md`, gold.replace(/Python\.$/m, 'Python'));
    }
    languages[lang] = { name: s.name, localize: s.localize, verbatimDirectives: s.verbatimDirectives, goldens: [g] };
  }
  const manifest = path.join(dir, 'manifest.yml');
  writeFileSync(manifest, stringify({ schema: 'benchmark-action-translation/goldens/1', languages }));

  // The sweep's source repository: two lectures in the TOC and one in a subdirectory (skipped).
  const lrepo = 'fake-owner/fake-lectures';
  const lsha = SHA('5');
  const toc = 'format: jb-book\nroot: s1\nchapters:\n  - file: s2\n  - file: sub/deep\n';
  const tree = [];
  for (const [p, text] of [['lectures/_toc.yml', toc], ['lectures/s1.md', SWEEP_LECTURE(1)], ['lectures/s2.md', SWEEP_LECTURE(2)], ['lectures/sub/deep.md', SWEEP_LECTURE(3)]]) {
    pin(lrepo, lsha, p, text);
    tree.push({ path: p, type: 'blob', size: Buffer.byteLength(text) });
  }
  routes[`https://api.github.com/repos/${lrepo}/commits/main`] = { json: { sha: lsha } };
  routes[`https://api.github.com/repos/${lrepo}/git/trees/${lsha}?recursive=1`] = { json: { truncated: false, tree } };
  const routesFile = path.join(dir, 'routes.json');
  writeFileSync(routesFile, JSON.stringify(routes));
  return { manifest, routesFile, sweepRepo: lrepo };
}

function modelEval(args, env) {
  return spawnSync(process.execPath, [BIN, ...args], { encoding: 'utf8', env, timeout: 600000 });
}

function setup(t) {
  const dir = mkdtempSync(path.join(tmpdir(), 'model-eval-e2e-'));
  if (process.env.MODEL_EVAL_E2E_KEEP) t.diagnostic(`kept: ${dir}`);
  else t.after(() => rmSync(dir, { recursive: true, force: true }));
  const fx = fixtures(dir);
  const out = path.join(dir, 'out');
  mkdirSync(path.join(out, 'history'), { recursive: true });
  // --record writes to a temporary copy of history/, never the repository's.
  copyFileSync(path.join(REPO_ROOT, 'history', 'README.md'), path.join(out, 'history', 'README.md'));
  const env = {
    ...process.env,
    // Home is the test's directory, so the root sits under it as a maintainer's does: the
    // report must carry neither path.
    HOME: dir,
    NODE_OPTIONS: `--import ${STUB}`,
    ANTHROPIC_API_KEY: 'sk-ant-test-not-a-key',
    ANTHROPIC_BASE_URL: 'http://fake-anthropic.invalid',
    FAKE_ROUTES: fx.routesFile,
    MODEL_EVAL_POLL_MS: '200',
    FAKE_API_PLAN: JSON.stringify({
      // ml: the candidate refuses its first draw, which owes a follow-up to 2 + 6 draws per model.
      // fa: the baseline breaks parity on its second draw (a structural failure).
      // sweep: the candidate refuses s1 on its one draw, which owes 6 draws per model there.
      refuse: [
        { model: C, target: `ml-x/${C}/ml/x/1` },
        { model: C, target: `runs/${C}/zh-cn/s1/1` },
      ],
      parityBreak: [{ model: B, target: `fa-x/${B}/fa/x/2` }],
    }),
  };
  const args = ['--engine', ENGINE, '--baseline', B, '--candidate', C, '--draws', '2', '--manifest', fx.manifest, '--root', path.join(dir, 'root'), '--out', out];
  return { dir, out, env, args, fx };
}

test('model-eval --yes runs end to end against the fake API, writes the report and records history', { skip, timeout: 900000 }, (t) => {
  const { dir, out, env, args, fx } = setup(t);
  const r = modelEval([...args, '--yes', '--record', '--sweep', fx.sweepRepo], env);
  const said = `${r.stdout}\n${r.stderr}`;
  assert.equal(r.status, 1, said); // 2 draws cannot PASS everything: the report holds INCONCLUSIVEs
  assert.doesNotMatch(said, /refusing to fetch/);

  const reports = path.join(out, 'reports');
  const [dirName] = readdirOf(reports);
  assert.match(dirName, new RegExp(`^\\d{4}-\\d{2}-\\d{2}-${C}-vs-${B}$`));
  const md = readFileSync(path.join(reports, dirName, 'REPORT.md'), 'utf8');
  const json = readFileSync(path.join(reports, dirName, 'report.json'), 'utf8');
  const report = JSON.parse(json);
  // No local path: the root is <root>, home is ~ (both spellings of the temporary directory),
  // and the engine, which is outside both, <engine>.
  for (const text of [md, json]) {
    for (const p of new Set([dir, realpathSync(dir), path.resolve(ENGINE), realpathSync(ENGINE)])) assert.ok(!text.includes(p), `the report holds ${p}`);
  }
  assert.equal(report.run.root, '<root>');
  assert.equal(report.engine.dir, '<engine>');
  assert.match(report.engine.sha, /^[0-9a-f]{40}$/);
  // The languages with only edition goldens say why no quality rule decided them.
  for (const lang of ['zh-cn', 'fa']) assert.match(md, new RegExp(`^\\| ${lang} \\| .*no quality gate, by design: its goldens are edition pages`, 'm'));
  assert.doesNotMatch(md, /^\| (ml|fr) \| .*no quality gate/m);
  assert.equal(report.arms.find((a) => a.id === 'ml-x' && a.model === C).runDir, `runs/ml-x/${C}`);
  assert.equal(report.schema, 'model-eval-report/1');
  assert.match(md, new RegExp(`^# ${C} vs ${B}: model-eval`));
  for (const lang of ['ml', 'fr', 'zh-cn', 'fa']) assert.match(md, new RegExp(`^## ${lang}: (PASS|FAIL|INCONCLUSIVE)$`, 'm'));
  assert.deepEqual(Object.keys(report.verdicts).sort(), ['fa', 'fr', 'ml', 'zh-cn']);
  assert.equal(report.engine.consistent, true);
  assert.ok(report.run.spentUSD > 0);

  const arm = (id, m) => report.arms.find((a) => a.id === id && a.model === m);
  // The follow-up ran: both models to 8 draws on ml-x, one refusal, not repeated.
  assert.deepEqual(report.run.followUpsRun, [{ id: 'ml-x', draws: 8 }]);
  assert.equal(arm('ml-x', C).draws, 8);
  assert.equal(arm('ml-x', B).draws, 8);
  assert.equal(arm('ml-x', C).refusals, 1);
  assert.equal(arm('ml-x', C).refusalCategories.none, 1);
  const ml = report.languages.find((l) => l.language === 'ml').comparisons[0];
  assert.equal(ml.refusals.perGolden[0].followUpOwed, false);
  assert.equal(ml.refusals.outcome, 'PASS', ml.refusals.reason);
  // Every successful draft was scored, with the metrics its golden gates on.
  assert.equal(arm('ml-x', C).metrics.adoption.n, 7);
  assert.equal(arm('ml-x', C).metrics.keepEnglishDiff.n, 7);
  assert.equal(arm('ml-x', B).metrics.adoption.n, 8);
  assert.ok(arm('ml-x', B).metrics.lintTotal, 'ml lints ran');
  assert.deepEqual(ml.metrics.map((m) => m.metric).sort(), ['adoption', 'keepEnglishDiff']);
  assert.ok(ml.reported.some((x) => x.metric === 'chrf' && /biased toward claude-sonnet-5/.test(x.note)));
  const fr = report.languages.find((l) => l.language === 'fr').comparisons[0];
  assert.deepEqual(fr.metrics.map((m) => m.metric).sort(), ['adoption', 'chrf']);
  assert.equal(arm('fr-x', C).metrics.chrf.n, 2);
  // The baseline's parity break on fa is a structural failure, not a refusal.
  assert.equal(arm('fa-x', B).structural, 1);
  assert.equal(arm('fa-x', B).byKind.parity, 1);
  assert.equal(report.structure[C].baseline.failures, 1);
  // The sweep: s1 refused once, followed up with 6 per model; s2 clean; sub/deep skipped.
  const sweep = report.sweep;
  assert.equal(sweep.language, 'zh-cn');
  assert.deepEqual(sweep.repos[0].skipped, ['lectures/sub/deep.md (in a subdirectory)']);
  const s1 = sweep.lectures.find((x) => x.id.endsWith('/s1.md'));
  assert.deepEqual(s1.candidate, { refusals: 1, valid: 7, draws: 7 });
  assert.deepEqual(s1.baseline, { refusals: 0, valid: 6, draws: 6 });
  assert.equal(s1.followUpOwed, false);
  const zh = report.languages.find((l) => l.language === 'zh-cn').comparisons[0];
  assert.ok(zh.sweep, 'the sweep counts toward zh-cn');

  // History: one row per language × model, appended.
  const rows = (lang) => readFileSync(path.join(out, 'history', `${lang}.jsonl`), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  for (const lang of ['ml', 'fr', 'zh-cn', 'fa']) {
    const h = rows(lang);
    assert.deepEqual(h.map((x) => x.role), ['baseline', 'candidate']);
    assert.equal(h[1].report, `reports/${dirName}/report.json`);
    assert.equal(h[1].model, C);
    assert.ok(['PASS', 'FAIL', 'INCONCLUSIVE'].includes(h[1].verdictVsBaseline));
    assert.equal(h[0].verdictVsBaseline, null);
    assert.ok(h[1].meanThinkingTokens > 0, 'the always-thinking candidate reports thinking');
    assert.equal(h[0].corrects, undefined);
  }
  assert.equal(rows('ml')[1].refusals, 1);

  // A rerun resumes: nothing left to draw, the report is rewritten, and history gains a
  // correction of each row rather than an edit.
  const before = report.run.spentUSD;
  const again = modelEval([...args, '--yes', '--record', '--sweep', fx.sweepRepo], env);
  assert.equal(again.status, 1, `${again.stdout}\n${again.stderr}`);
  assert.match(again.stdout, /already holds runs of this evaluation that spent/);
  const report2 = JSON.parse(readFileSync(path.join(reports, dirName, 'report.json'), 'utf8'));
  assert.equal(report2.run.spentUSD, before, 'a resume draws nothing more');
  const h = rows('ml');
  assert.equal(h.length, 4);
  assert.deepEqual(h[2].corrects, { report: h[0].report, model: h[0].model, generatedAt: h[0].generatedAt });
  assert.deepEqual(h[3].corrects?.model, C);

  // A top-up of one language in the same root gets its own report directory, leaves the full
  // run's report alone, and counts only its own directories toward its stop. --draws 3 owes the
  // refused golden 3 + 6 = 9 draws per model, one more than it has.
  const top = modelEval([...args, '--languages', 'ml', '--draws', '3', '--yes'], env);
  assert.equal(top.status, 1, `${top.stdout}\n${top.stderr}`);
  const r3 = JSON.parse(readFileSync(path.join(reports, `${dirName}-ml`, 'report.json'), 'utf8'));
  assert.deepEqual(Object.keys(r3.verdicts), ['ml']);
  assert.deepEqual(r3.run.followUpsRun, [{ id: 'ml-x', draws: 9 }]);
  assert.ok(r3.run.spentUSD < report2.run.spentUSD, 'only ml-x counts');
  const full = JSON.parse(readFileSync(path.join(reports, dirName, 'report.json'), 'utf8'));
  assert.equal(full.generatedAt, report2.generatedAt);

  // A smaller run after a larger one in the same root: the cells keep their 3 draws (rate-check
  // never shrinks a cell), and the report names them as such, not as follow-ups.
  assert.equal(modelEval([...args, '--languages', 'fa', '--draws', '3', '--yes'], env).status, 1);
  const small = modelEval([...args, '--languages', 'fa', '--draws', '2', '--yes'], env);
  assert.equal(small.status, 1, `${small.stdout}\n${small.stderr}`);
  const r4 = JSON.parse(readFileSync(path.join(reports, `${dirName}-fa`, 'report.json'), 'utf8'));
  assert.deepEqual(r4.run.followUpsRun, []);
  assert.deepEqual(r4.run.extraDraws, [{ id: 'fa-x', draws: 3 }]);
  assert.match(readFileSync(path.join(reports, `${dirName}-fa`, 'REPORT.md'), 'utf8'), /an earlier, larger run in this root left more on fa-x \(3\), and every draw counts/);
});

test('model-eval stops at the cost cap: draws in flight stopped, report marked stopped, nothing recorded', { skip, timeout: 600000 }, (t) => {
  const { dir, out, env, args } = setup(t);
  // Each model's second fr draw hangs for a minute: the stop must cut it short.
  env.FAKE_API_PLAN = JSON.stringify({ slow: [B, C].map((model) => ({ model, target: `fr-x/${model}/fr/x/2`, ms: 60000 })) });
  const started = Date.now();
  const r = modelEval([...args, '--languages', 'fr,zh-cn', '--yes', '--record', '--max-cost', '0.000001'], env);
  assert.ok(Date.now() - started < 45000, 'the hanging draws were stopped, not waited for');
  const said = `${r.stdout}\n${r.stderr}`;
  assert.equal(r.status, 1, said);
  assert.match(r.stdout, /Not recorded: the run stopped at its cost limit/);
  const [dirName] = readdirOf(path.join(out, 'reports'));
  assert.match(dirName, new RegExp(`-${C}-vs-${B}-fr-zh-cn$`), 'a subset run gets its own report directory');
  const report = JSON.parse(readFileSync(path.join(out, 'reports', dirName, 'report.json'), 'utf8'));
  assert.equal(report.run.stopped.reason, 'cost');
  assert.ok(Object.values(report.verdicts).every((v) => v !== 'PASS'), 'missing data never passes');
  assert.equal(existsSync(path.join(out, 'history', 'fr.jsonl')), false);
  // The first golden's pair was stopped mid-run: rate-check leaves its draws unfinished and
  // writes no summary, so the arms are missing. The second golden never launched.
  for (const id of ['fr-x', 'zh-cn-x']) for (const m of [B, C]) assert.equal(report.arms.find((a) => a.id === id && a.model === m).present, false, `${id} × ${m}`);
  for (const m of [B, C]) {
    const cell = path.join(dir, 'root', 'runs', 'fr-x', m, 'fr', 'x');
    assert.equal(existsSync(path.join(cell, '1.exit')), true, `${m} draw 1 finished`);
    assert.equal(existsSync(path.join(cell, '2.exit')), false, `${m} draw 2 was stopped`);
  }
  assert.match(r.stdout, /fr-x × claude-sonnet-5: exit 130/);
});

test('Ctrl-C stops the draws in flight, writes no report, and a rerun resumes', { skip, timeout: 600000 }, async (t) => {
  const { dir, out, env, args } = setup(t);
  const slowEnv = { ...env, FAKE_API_PLAN: JSON.stringify({ slow: [B, C].map((model) => ({ model, target: `fa-x/${model}/fa/x/2`, ms: 60000 })) }) };
  const child = spawn(process.execPath, [BIN, ...args, '--languages', 'fa', '--yes'], { env: slowEnv, stdio: ['ignore', 'pipe', 'pipe'] });
  let said = '';
  child.stdout.on('data', (b) => (said += b));
  child.stderr.on('data', (b) => (said += b));
  const exited = new Promise((resolve) => child.on('exit', (code) => resolve(code)));
  const first = (m) => path.join(dir, 'root', 'runs', 'fa-x', m, 'fa', 'x', '1.exit');
  const deadline = Date.now() + 60000;
  while (!(existsSync(first(B)) && existsSync(first(C)))) {
    assert.ok(Date.now() < deadline, `draw 1 never finished:\n${said}`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  child.kill('SIGINT');
  assert.equal(await exited, 130, said);
  assert.match(said, /Interrupted: Ctrl-C/);
  assert.equal(existsSync(path.join(out, 'reports')), false, 'no report from an interrupted run');
  for (const m of [B, C]) assert.equal(existsSync(path.join(dir, 'root', 'runs', 'fa-x', m, 'fa', 'x', '2.exit')), false);

  // The rerun (no slow draws now) draws only what was left: draw 2 of each model.
  const again = modelEval([...args, '--languages', 'fa', '--yes'], env);
  assert.equal(again.status, 1, `${again.stdout}\n${again.stderr}`);
  assert.match(again.stdout, /rate-check \(resume\) --draws 2/);
  const [name] = readdirOf(path.join(out, 'reports'));
  const report = JSON.parse(readFileSync(path.join(out, 'reports', name, 'report.json'), 'utf8'));
  for (const m of [B, C]) assert.equal(report.arms.find((a) => a.id === 'fa-x' && a.model === m).draws, 2);

  // A draw report with no cost in this evaluation's directories: the stop cannot count it, so
  // the next run is refused before it fetches or draws anything.
  writeFileSync(path.join(dir, 'root', 'runs', 'fa-x', B, 'fa', 'x', '9.json'), JSON.stringify({ schema: 'translate-init-report/1', costUSD: null }));
  const refused = modelEval([...args, '--languages', 'fa', '--yes'], env);
  assert.equal(refused.status, 2, `${refused.stdout}\n${refused.stderr}`);
  assert.match(refused.stderr, /holds 1 draw report\(s\) of this evaluation with no costUSD, which the cost stop cannot count/);
  assert.doesNotMatch(refused.stdout, /Fetching/);
});

function readdirOf(dir) {
  return existsSync(dir) ? readdirSync(dir).sort() : [];
}
