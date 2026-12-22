import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Supervisor } from '../lib/run.mjs';

// A stand-in rate-check: its first argument says how it ends.
const SCRIPT = `#!/usr/bin/env bash
case "$1" in
  exit0) exit 0 ;;
  exit1) exit 1 ;;
  exit2) exit 2 ;;
  exit3) sleep 0.3; exit 3 ;;
  exit130) exit 130 ;;
  hang) trap 'kill $! 2>/dev/null; exit 130' TERM; sleep 30 & wait; exit 0 ;;
esac
exit 99
`;

function supervisor(t) {
  const dir = mkdtempSync(path.join(tmpdir(), 'model-eval-run-'));
  const rateCheck = path.join(dir, 'rate-check.sh');
  writeFileSync(rateCheck, SCRIPT);
  chmodSync(rateCheck, 0o755);
  const sup = new Supervisor({ engine: { rateCheck }, root: dir, spendDirs: () => [], capUSD: null, pollMs: 50, log: () => {} });
  t.after(() => {
    sup.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const job = (mode) => ({ label: mode, args: [mode], runDir: path.join(dir, mode) });
  return { sup, job };
}

test('rate-check exits 0 and 1 are data: the run goes on', async (t) => {
  const { sup, job } = supervisor(t);
  const r = await sup.batch([job('exit0'), job('exit1')]);
  assert.deepEqual(r.map((x) => x.code), [0, 1]);
  assert.equal(sup.stopped, null);
  assert.equal((await sup.batch([job('exit0')])).length, 1, 'the next batch still launches');
});

test('rate-check exit 2 stops the run with an error, and nothing more launches', async (t) => {
  const { sup, job } = supervisor(t);
  await sup.batch([job('exit2')]);
  assert.equal(sup.stopped?.reason, 'error');
  assert.match(sup.stopped.detail, /exit2: rate-check exited 2/);
  assert.deepEqual(await sup.batch([job('exit0')]), []);
});

test('an unexpected exit (3) is an error and stops its sibling at once', async (t) => {
  const { sup, job } = supervisor(t);
  const started = Date.now();
  const r = await sup.batch([job('exit3'), job('hang')]);
  assert.ok(Date.now() - started < 10000, 'the hanging sibling was stopped, not waited for');
  assert.equal(sup.stopped?.reason, 'error');
  assert.match(sup.stopped.detail, /exit3: rate-check exited 3/);
  assert.equal(r.find((x) => x.label === 'hang').code, 130);
});

test('rate-check exit 130 is an interruption', async (t) => {
  const { sup, job } = supervisor(t);
  await sup.batch([job('exit130')]);
  assert.equal(sup.stopped?.reason, 'interrupted');
});

test('SIGTERM and SIGHUP are passed on to the rate-checks, as SIGINT is', (t) => {
  const { sup } = supervisor(t);
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
    assert.ok(process.listeners(signal).includes(sup.onSignal[signal]), signal);
  }
  sup.close();
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) assert.ok(!process.listeners(signal).includes(sup.onSignal[signal]));
});
