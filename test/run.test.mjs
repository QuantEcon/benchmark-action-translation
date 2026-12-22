import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { REPO_ROOT } from '../lib/manifest.mjs';
import { ASSUMPTIONS } from '../lib/plan.mjs';
import { Supervisor, rateCheckArgs, spentUSD } from '../lib/run.mjs';

// A stand-in rate-check: its first argument says how it ends. `hang` and `unpriced` stop on
// SIGTERM as rate-check does (exit 130); `hang` writes its pid to the file named by $2, if any.
const SCRIPT = `#!/usr/bin/env bash
case "$1" in
  exit0) exit 0 ;;
  exit1) exit 1 ;;
  exit2) exit 2 ;;
  exit3) sleep 0.3; exit 3 ;;
  exit130) exit 130 ;;
  hang)
    trap 'kill $! 2>/dev/null; exit 130' TERM INT
    [ -n "$2" ] && echo $$ > "$2"
    sleep 30 & wait; exit 0 ;;
  unpriced)
    trap 'kill $! 2>/dev/null; exit 130' TERM INT
    mkdir -p "$2" && printf '{"schema":"translate-init-report/1","costUSD":null}' > "$2/1.json"
    sleep 5 & wait; exit 0 ;;
esac
exit 99
`;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Kill a stand-in's whole process group: a test that fails must not leave one running. */
function reap(pid) {
  try {
    process.kill(-pid, 'SIGKILL');
  } catch {
    /* gone */
  }
}

const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

function standIn(t) {
  const dir = mkdtempSync(path.join(tmpdir(), 'model-eval-run-'));
  const rateCheck = path.join(dir, 'rate-check.sh');
  writeFileSync(rateCheck, SCRIPT);
  chmodSync(rateCheck, 0o755);
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return { dir, rateCheck };
}

function supervisor(t, { capUSD = null, log = () => {} } = {}) {
  const { dir, rateCheck } = standIn(t);
  const spendDir = path.join(dir, 'spend');
  const sup = new Supervisor({ engine: { rateCheck }, root: dir, spendDirs: () => [spendDir], capUSD, pollMs: 50, log });
  // Every child's pid, so that a test failing on the old code still reaps what it started.
  const pids = [];
  const add = sup.children.add.bind(sup.children);
  sup.children.add = (child) => {
    pids.push(child.pid);
    return add(child);
  };
  t.after(() => {
    sup.close();
    pids.forEach(reap);
  });
  const job = (mode, ...rest) => ({ label: mode, args: [mode, ...rest], runDir: path.join(dir, mode) });
  return { sup, job, dir, spendDir, pids };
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

test('SIGTERM and SIGHUP to model-eval interrupt a batch in flight, as Ctrl-C does', async (t) => {
  for (const [signal, detail] of [['SIGTERM', /^SIGTERM$/], ['SIGHUP', /^SIGHUP \(the terminal closed\)$/], ['SIGINT', /^Ctrl-C$/]]) {
    const { sup, job, dir } = supervisor(t);
    const pidFile = path.join(dir, 'hang.pid');
    const started = Date.now();
    const batch = sup.batch([job('hang', pidFile)]);
    while (!existsSync(pidFile)) await sleep(20); // its trap is set
    process.emit(signal, signal);
    const [r] = await batch;
    assert.ok(Date.now() - started < 10000, `${signal}: the draw was stopped, not waited for`);
    assert.equal(r.code, 130, signal);
    assert.equal(sup.stopped?.reason, 'interrupted', signal);
    assert.match(sup.stopped.detail, detail);
    sup.close();
    for (const s of ['SIGINT', 'SIGTERM', 'SIGHUP']) assert.ok(!process.listeners(s).includes(sup.onSignal[s]), `${s} handler removed`);
  }
});

test('a draw report with no costUSD stops the run: spend that cannot be counted is never $0', async (t) => {
  const { sup, job, spendDir } = supervisor(t, { capUSD: 100 });
  const started = Date.now();
  const [r] = await sup.batch([job('unpriced', spendDir)]);
  assert.ok(Date.now() - started < 4000, 'stopped at the next poll, not left to finish');
  assert.equal(r.code, 130);
  assert.equal(sup.stopped?.reason, 'unpriced');
  assert.match(sup.stopped.detail, /^1 draw report carries no costUSD, so the spend cannot be counted against the \$100\.00 stop$/);
  assert.deepEqual(spentUSD([spendDir]), { usd: 0, reports: 1, unpriced: 1 });
  assert.deepEqual(await sup.batch([job('exit0')]), [], 'nothing more launches');
});

test('a job that cannot be started stops its batch: the one already running is killed, not orphaned', async (t) => {
  const { sup, job, dir, pids } = supervisor(t);
  // openSync(…, 'a') on a directory throws EISDIR: the second launch fails after the first spawned.
  mkdirSync(path.join(dir, 'logs', 'second.log'), { recursive: true });
  const r = await sup.batch([job('hang'), job('second')]);
  assert.equal(sup.stopped?.reason, 'error');
  assert.match(sup.stopped.detail, /^second: rate-check could not be started: EISDIR/);
  assert.deepEqual(r.map((x) => x.label), ['hang']);
  assert.equal(sup.children.size, 0, 'no child is left running');
  assert.equal(pids.length, 1);
  assert.equal(alive(pids[0]), false, 'the first rate-check was killed');
});

test("'error' then 'exit' from one rate-check: its log is closed once and it is reported once", async (t) => {
  const lines = [];
  const { sup, job, dir, pids } = supervisor(t, { log: (s) => lines.push(s) });
  const pidFile = path.join(dir, 'hang.pid');
  const batch = sup.batch([job('hang', pidFile)]);
  while (!existsSync(pidFile)) await sleep(20);
  const child = [...sup.children][0];
  child.emit('error', new Error('a stand-in error')); // done(2), and the child is SIGTERMed
  const [r] = await batch;
  assert.equal(r.code, 2);
  const deadline = Date.now() + 10000;
  while (child.exitCode === null && child.signalCode === null) {
    assert.ok(Date.now() < deadline, 'the child exited');
    await sleep(20);
  }
  await sleep(50); // the real 'exit' has fired
  assert.equal(child.exitCode, 130, "the child was stopped after its 'error'");
  assert.equal(lines.filter((l) => l.startsWith('  ◂ hang')).length, 1, 'reported once');
  assert.equal(sup.stopped?.reason, 'error');
  assert.equal(alive(pids[0]), false);
});

test('model-eval exiting on an uncaught error stops the rate-checks still running', (t) => {
  const { dir, rateCheck } = standIn(t);
  const pidFile = path.join(dir, 'hang.pid');
  t.after(() => existsSync(pidFile) && reap(Number(readFileSync(pidFile, 'utf8'))));
  const script = path.join(dir, 'crash.mjs');
  writeFileSync(
    script,
    `import { existsSync } from 'node:fs';
import { Supervisor } from ${JSON.stringify(pathToFileURL(path.join(REPO_ROOT, 'lib', 'run.mjs')).href)};
const sup = new Supervisor({ engine: { rateCheck: ${JSON.stringify(rateCheck)} }, root: ${JSON.stringify(dir)}, spendDirs: () => [], capUSD: null, pollMs: 50, log: () => {} });
sup.batch([{ label: 'hang', args: ['hang', ${JSON.stringify(pidFile)}], runDir: ${JSON.stringify(dir)} }]);
const wait = setInterval(() => {
  if (!existsSync(${JSON.stringify(pidFile)})) return;
  clearInterval(wait);
  throw new Error('a stand-in bug');
}, 20);
`
  );
  const r = spawnSync(process.execPath, [script], { encoding: 'utf8', timeout: 20000 });
  assert.equal(r.status, 1, r.stderr);
  assert.match(r.stderr, /a stand-in bug/);
  const pid = Number(readFileSync(pidFile, 'utf8'));
  const deadline = Date.now() + 5000;
  while (alive(pid) && Date.now() < deadline) spawnSync('sleep', ['0.05']);
  assert.equal(alive(pid), false, 'the rate-check was stopped on the way out');
});

test('close() with a rate-check still running stops it rather than leave it unwatched', async (t) => {
  const { sup, job, dir } = supervisor(t);
  const pidFile = path.join(dir, 'hang.pid');
  const batch = sup.batch([job('hang', pidFile)]);
  while (!existsSync(pidFile)) await sleep(20);
  sup.close();
  const [r] = await batch;
  assert.equal(r.code, 130);
  assert.equal(sup.stopped?.reason, 'error');
  assert.match(sup.stopped.detail, /stopped watching with rate-checks running/);
  assert.ok(!process.listeners('exit').includes(sup.onExit), 'the exit handler is removed');
});

test('a cost stop that is not a finite, positive amount is refused', (t) => {
  const { dir, rateCheck } = standIn(t);
  for (const capUSD of [NaN, Infinity, 0, -1]) {
    assert.throws(() => new Supervisor({ engine: { rateCheck }, root: dir, spendDirs: () => [], capUSD }), /finite, positive/, String(capUSD));
  }
});

test('rate-check is told the --parallel the plan prices', () => {
  const args = rateCheckArgs({ sourceDir: '/s', fixtures: ['a.md'], language: 'fr', localize: 'default', model: 'm', draws: 6, runDir: path.join(tmpdir(), 'model-eval-no-such-run') });
  assert.equal(args[args.indexOf('--parallel') + 1], String(ASSUMPTIONS.parallel));
  assert.equal(ASSUMPTIONS.parallel, 6);
});
