import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { reportDirName, scrubPaths } from '../lib/report.mjs';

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
