import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { REPO_ROOT } from '../lib/manifest.mjs';

const SCORE = path.join(REPO_ROOT, 'lib', 'score.py');

function py(args, input) {
  return spawnSync('python3', ['-I', SCORE, ...args], { input, encoding: 'utf8' });
}

test('score.py --self-test passes', () => {
  const r = py(['--self-test']);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /score\.py self-test: (\d+) of \1 checks passed/);
});

test('score.py scores a post-edited ml golden end to end', (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'score-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const g = path.join(dir, 'golden');
  mkdirSync(g);
  const doc = (body) => `---\njupytext: {}\n---\n\n(top)=\n# Title\n\n${body}\n\n\`\`\`{exercise-start}\n:label: e1\n\`\`\`\nEnglish exercise text here.\n\`\`\`{exercise-end}\n\`\`\`\n`;
  writeFileSync(path.join(g, 'source.md'), doc('The source text is English.'));
  writeFileSync(path.join(g, 'seed.md'), doc('ഇത് പഴയ വാചകം ആണ് data'));
  writeFileSync(path.join(g, 'gold.md'), doc('ഇത് പുതിയ വാചകം ആണ് data'));
  writeFileSync(path.join(dir, 'good.md'), doc('ഇത് പുതിയ വാചകം ആണ് data'));
  writeFileSync(path.join(dir, 'old.md'), doc('ഇത് പഴയ വാചകം ആണ് data'));
  writeFileSync(path.join(dir, 'english.md'), doc('This is the English text, untranslated.'));
  const job = {
    id: 'ml-x',
    kind: 'post-edited',
    language: 'ml',
    verbatimDirectives: true,
    dir: g,
    drafts: ['good', 'old', 'english', 'missing'].map((n, i) => ({ path: path.join(dir, `${n}.md`), model: 'm', draw: i + 1 })),
    mlMetrics: null,
  };
  const r = py(['--job', '-'], JSON.stringify(job));
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.equal(out.schema, 'golden-score/1');
  assert.equal(out.sites, 1);
  const [good, old, english, missing] = out.drafts;
  assert.equal(good.chrf, 100);
  assert.equal(good.adoption, 1);
  assert.equal(old.adoption, 0);
  assert.equal(old.seedForm, 1);
  assert.equal(english.neither, 1);
  assert.ok(english.keepEnglishDiff > 0.5, 'an English draft is far from the gold on keep-English');
  assert.equal(good.keepEnglishDiff, 0);
  // The exercise region is English in every file and is not prose: it cannot pull the share.
  assert.equal(out.gold.keepEnglishShare, 0.8); // 16 Malayalam letters, 4 Latin; the heading is not a paragraph
  assert.equal(missing.chrf, null);
  assert.match(missing.errors[0], /unreadable draft/);
});
