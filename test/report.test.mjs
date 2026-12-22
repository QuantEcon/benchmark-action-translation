import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { buildReport, placeOf, reportDirName, scrubPaths } from '../lib/report.mjs';

test('scrubPaths replaces whole path segments only: a sibling that shares a prefix is left alone', () => {
  const root = '/no-such/a/root';
  const home = '/no-such/Users/mm';
  const text = [
    `run ${root}/runs/x and ${root}2/runs/y`,
    `"${root}" (${root}) '${root}'.`,
    `home ${home}/work, not ${home}cky/work or /elsewhere${home}`,
    `log at ${home}. Then file://${home}/x.`,
    `engine /opt/at/glossary/ml.json; /opt/atlas stays`,
  ].join('\n');
  assert.equal(
    scrubPaths(text, { root, home, engine: '/opt/at' }),
    [
      `run <root>/runs/x and ${root}2/runs/y`,
      `"<root>" (<root>) '<root>'.`,
      `home ~/work, not ${home}cky/work or /elsewhere${home}`,
      'log at ~. Then file://~/x.',
      'engine <engine>/glossary/ml.json; /opt/atlas stays',
    ].join('\n')
  );
  // An engine below home is written as home's, not as <engine>.
  assert.equal(scrubPaths(`${home}/work/at/dist`, { root, home, engine: `${home}/work/at` }), '~/work/at/dist');
});

test("placeOf, and the report's engine.dir: below the root or home as such, anywhere else <engine>", () => {
  const root = '/no-such/h/.cache/tat/b__c';
  const home = '/no-such/h';
  assert.equal(placeOf(`${root}/runs/x`, { root, home }), '<root>/runs/x');
  assert.equal(placeOf(root, { root, home }), '<root>');
  assert.equal(placeOf(`${home}/work/at`, { root, home }), '~/work/at');
  assert.equal(placeOf(`${home}2/work/at`, { root, home }), null);
  assert.equal(placeOf('/opt/at', { root, home }), null);
  const ev = { baseline: 'b', candidate: 'c', also: [], draws: 2, languages: [], engines: { consistent: true, engines: [] }, structure: {}, followUps: [], options: {} };
  const report = (dir) => buildReport({ evaluation: ev, goldens: [], arms: {}, engine: { dir, sha: 'f'.repeat(40), version: '1.0.0' }, plan: null, run: { root, spentUSD: 0 }, home });
  assert.equal(report(`${home}/work/at`).engine.dir, '~/work/at');
  assert.equal(report('/opt/at').engine.dir, '<engine>');
  assert.equal(report('/opt/at').engine.sha, 'f'.repeat(40), 'the commit still identifies it');
});

test('scrubPaths: the root becomes <root> and home becomes ~, as given and with symlinks resolved', (t) => {
  // On macOS the temporary directory is a symlink (/tmp → /private/tmp, /var → /private/var),
  // so it has the two spellings a real home and root can have in rate-check's output.
  const real = mkdtempSync(path.join(tmpdir(), 'model-eval-home-'));
  t.after(() => rmSync(real, { recursive: true, force: true }));
  const home = path.join(real, 'home');
  const root = path.join(home, '.cache', 'tat', 'b__c');
  mkdirSync(root, { recursive: true });
  const text = [
    `engine ${home}/work/action-translation`,
    `run ${root}/runs/ml-x/claude-sonnet-5/summary.json`,
    `rate-check wrote ${realpathSync(root)}/runs/x`,
    `glossary ${realpathSync(home)}/work/action-translation/glossary/ml.json`,
  ].join('\n');
  const out = scrubPaths(text, { root, home });
  assert.equal(out, ['engine ~/work/action-translation', 'run <root>/runs/ml-x/claude-sonnet-5/summary.json', 'rate-check wrote <root>/runs/x', 'glossary ~/work/action-translation/glossary/ml.json'].join('\n'));
  assert.ok(!out.includes(real) && !out.includes(realpathSync(real)));
});

test('reportDirName: a language subset gets its own directory', () => {
  assert.equal(reportDirName('2026-12-22', 'claude-sonnet-5', 'claude-sonnet-5-6'), '2026-12-22-claude-sonnet-5-6-vs-claude-sonnet-5');
  assert.equal(reportDirName('2026-12-22', 'claude-sonnet-5', 'claude-sonnet-5-6', ['ml']), '2026-12-22-claude-sonnet-5-6-vs-claude-sonnet-5-ml');
});
