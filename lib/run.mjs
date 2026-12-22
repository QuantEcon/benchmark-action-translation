// The billed part of model-eval: draw through the engine's rate-check, watch the spend, score
// the drafts. Everything here works on files; the verdicts are lib/rules.mjs's.
import { spawn, spawnSync } from 'node:child_process';
import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { parse as parseYaml } from 'yaml';
import { REPO_ROOT } from './manifest.mjs';
import { ASSUMPTIONS } from './plan.mjs';

export const SCORE_PY = path.join(REPO_ROOT, 'lib', 'score.py');
const REPORT_FILE = /^\d+(\.infra\d+)?\.json$/;

// ─── layout ──────────────────────────────────────────────────────────────────────

export const runDirOf = (root, id, model) => path.join(root, 'runs', id, model);
export const sweepDirOf = (root, repo, sha) => path.join(root, 'sweep', repo.replace('/', '__'), sha.slice(0, 12));

/** True when `child` is `parent` or below it. */
export function isInside(child, parent) {
  const rel = path.relative(path.resolve(parent), path.resolve(child));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/** DRAWS from a rate-check run's meta.txt, or 0 when there is no run. */
export function metaDraws(runDir) {
  const meta = path.join(runDir, 'meta.txt');
  if (!existsSync(meta)) return 0;
  const m = readFileSync(meta, 'utf8').match(/^DRAWS='?(\d+)/m);
  return m ? Number(m[1]) : 0;
}

// ─── spend ───────────────────────────────────────────────────────────────────────

/**
 * What this run's directories have spent so far: the sum of costUSD over every init report
 * under them (`<i>.json` and the `<i>.infraK.json` of redrawn attempts). Only the run's own
 * golden × model and sweep directories count, so an earlier run on other languages in the same
 * root does not eat into this one's stop. A draw still in flight has no report yet and is not
 * counted. A report with no costUSD is counted in `unpriced`, never as $0: the stop treats any
 * as a reason to stop.
 * @param dirs the run's directories (missing ones count nothing)
 */
export function spentUSD(dirs) {
  let usd = 0;
  let reports = 0;
  let unpriced = 0;
  const walk = (dir) => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (REPORT_FILE.test(e.name)) {
        let r;
        try {
          r = JSON.parse(readFileSync(p, 'utf8'));
        } catch {
          continue; // being written
        }
        if (r?.schema !== 'translate-init-report/1') continue;
        reports++;
        if (typeof r.costUSD === 'number' && Number.isFinite(r.costUSD) && r.costUSD >= 0) usd += r.costUSD;
        else unpriced++;
      }
    }
  };
  for (const dir of dirs) walk(dir);
  return { usd, reports, unpriced };
}

// ─── rate-check ──────────────────────────────────────────────────────────────────

/**
 * rate-check's arguments for one cell. --parallel is passed, not left to rate-check's default,
 * because the plan prices a cell's first batch of that many draws as cache writes.
 */
export function rateCheckArgs({ sourceDir, fixtures, language, localize, model, draws, runDir }) {
  const args = [
    '--source-dir', sourceDir,
    '--fixtures', fixtures.join(','),
    '--languages', language,
    '--localize', localize,
    '--model', model,
    '--parallel', String(ASSUMPTIONS.parallel),
    '--draws', String(Math.max(draws, metaDraws(runDir))),
    '--max-refusals', '1000000',
    '--run-dir', runDir,
  ];
  if (existsSync(path.join(runDir, 'meta.txt'))) args.push('--resume');
  return args;
}

/**
 * Runs rate-check processes and stops them: at the cost cap (SIGTERM), on Ctrl-C (SIGINT,
 * forwarded), or when one exits 2. rate-check stops its own draws on either signal and exits
 * 130, leaving them unfinished for a resume. Children get their own process group, so a Ctrl-C
 * at the terminal reaches them only through here, and no exit path may leave one running: a
 * launch that fails stops its batch, and model-eval's exit, whatever its cause, SIGTERMs the rest.
 */
export class Supervisor {
  /**
   * @param spendDirs () => the run's directories, whose reports count toward capUSD
   * @param capUSD    the cost stop: a finite, positive amount (null only in tests: no stop)
   */
  constructor({ engine, root, spendDirs, capUSD, pollMs = 15000, log = console.log, env = process.env }) {
    if (capUSD !== null && capUSD !== undefined && !(Number.isFinite(capUSD) && capUSD > 0)) {
      throw new Error(`the cost stop must be a finite, positive amount, not ${capUSD}`);
    }
    Object.assign(this, { engine, root, spendDirs, capUSD, pollMs, log, env });
    this.children = new Set();
    this.stopped = null; // null | {reason: 'cost'|'unpriced'|'interrupted'|'error', detail}
    // The rate-checks are detached (their own process group), so a signal to model-eval does not
    // reach them: pass each on, so that a closed terminal or a kill leaves no orphaned draws.
    this.onSignal = {
      SIGINT: () => this.stop('interrupted', 'Ctrl-C', 'SIGINT'),
      SIGTERM: () => this.stop('interrupted', 'SIGTERM', 'SIGTERM'),
      SIGHUP: () => this.stop('interrupted', 'SIGHUP (the terminal closed)', 'SIGTERM'),
    };
    for (const [signal, handler] of Object.entries(this.onSignal)) process.on(signal, handler);
    // An uncaught error or a process.exit() with draws in flight: stop them on the way out.
    this.onExit = () => this.stop('error', 'model-eval exited with rate-checks running');
    process.on('exit', this.onExit);
  }

  /** Remove the handlers; any rate-check still running is stopped, never left unwatched. */
  close() {
    for (const [signal, handler] of Object.entries(this.onSignal)) process.removeListener(signal, handler);
    process.removeListener('exit', this.onExit);
    if (this.children.size) this.stop('error', 'model-eval stopped watching with rate-checks running');
  }

  stop(reason, detail, signal = 'SIGTERM') {
    if (!this.stopped) this.stopped = { reason, detail };
    for (const child of this.children) {
      try {
        process.kill(child.pid, signal);
      } catch {
        /* already gone */
      }
    }
  }

  /**
   * Stops the run once what it has spent reaches the cap, or as soon as any report carries no
   * cost: spend that cannot be counted is never taken as $0.
   */
  overCap() {
    if (this.capUSD === null || this.capUSD === undefined) return false;
    const { usd, unpriced } = spentUSD(this.spendDirs());
    if (unpriced > 0) {
      this.stop('unpriced', `${unpriced} draw report${unpriced === 1 ? '' : 's'} carr${unpriced === 1 ? 'ies' : 'y'} no costUSD, so the spend cannot be counted against the $${this.capUSD.toFixed(2)} stop`);
      return true;
    }
    if (usd >= this.capUSD) {
      this.stop('cost', `spent $${usd.toFixed(2)} of the $${this.capUSD.toFixed(2)} stop`);
      return true;
    }
    return false;
  }

  /**
   * Run jobs [{label, args, runDir}] together; resolves to [{label, code, runDir}] when all that
   * started have exited. A job that cannot be started stops the batch: the ones already running
   * are SIGTERMed and waited for, and the run stops with an error.
   */
  async batch(jobs) {
    if (this.stopped || this.overCap()) return [];
    mkdirSync(path.join(this.root, 'logs'), { recursive: true });
    const timer = setInterval(() => this.overCap(), this.pollMs);
    const running = [];
    try {
      for (const job of jobs) {
        try {
          running.push(this.launch(job));
        } catch (e) {
          this.stop('error', `${job.label}: rate-check could not be started: ${e.message}`);
          break;
        }
      }
      return await Promise.all(running);
    } finally {
      clearInterval(timer);
    }
  }

  launch({ label, args, runDir }) {
    const logFile = path.join(this.root, 'logs', `${label.replace(/[^\w.@-]+/g, '_')}.log`);
    const fd = openSync(logFile, 'a');
    let child;
    try {
      child = spawn('bash', [this.engine.rateCheck, ...args], { detached: true, stdio: ['ignore', fd, fd], env: this.env });
    } catch (e) {
      closeSync(fd);
      throw e;
    }
    this.log(`  ▸ ${label}: rate-check ${args.includes('--resume') ? '(resume) ' : ''}--draws ${args[args.indexOf('--draws') + 1]}`);
    this.children.add(child);
    return new Promise((resolve) => {
      let finished = false;
      const done = (code) => {
        if (finished) return; // 'error' and 'exit' can both fire: close the log once, report once
        finished = true;
        this.children.delete(child);
        closeSync(fd);
        if (code === 2 || (code !== 0 && code !== 1 && code !== 130)) {
          this.stop('error', `${label}: rate-check exited ${code} (see ${logFile})`);
        } else if (code === 130 && !this.stopped) {
          this.stop('interrupted', `${label}: rate-check was interrupted`);
        }
        const verdict = readSummary(runDir)?.verdict ?? 'no summary';
        this.log(`  ◂ ${label}: exit ${code} · ${verdict} · spent so far $${spentUSD(this.spendDirs()).usd.toFixed(2)}`);
        resolve({ label, code, runDir, logFile });
      };
      child.on('error', (e) => {
        this.log(`  ✗ ${label}: ${e.message}`);
        // The process may still be running (a failed kill or send): it is no longer watched
        if (child.pid) {
          try {
            process.kill(child.pid, 'SIGTERM');
          } catch {
            /* already gone */
          }
        }
        done(2);
      });
      child.on('exit', (code, signal) => done(code ?? (signal === 'SIGINT' ? 130 : 2)));
    });
  }
}

export function readSummary(runDir) {
  try {
    return JSON.parse(readFileSync(path.join(runDir, 'summary.json'), 'utf8'));
  } catch {
    return null;
  }
}

// ─── arms ────────────────────────────────────────────────────────────────────────

/**
 * One rate-check cell as rules.mjs's arm. A missing or unreadable summary.json is a missing
 * arm (present: false). `okDraws` are the successful drafts to score.
 */
export function armFromCell(summary, cell, runDir) {
  const refusals = cell.byKind?.['model-refusal'] ?? 0;
  const current = (cell.drawsDetail ?? []).filter((d) => d.attempt === 'current');
  const ok = current.filter((d) => d.status === 'ok');
  const stem = cell.fixture.replace(/\.md$/, '');
  return {
    present: true,
    runDir,
    fixture: cell.fixture,
    language: cell.language,
    classification: summary.classification,
    engine: {
      shaFull: summary.engine?.shaFull ?? null,
      sha: summary.engine?.sha ?? null,
      version: summary.engine?.version ?? null,
      sdkVersion: summary.engine?.sdkVersion ?? null,
    },
    model: summary.model,
    verdict: cell.verdict,
    draws: cell.draws,
    completed: cell.completed,
    notRun: cell.notRun,
    attempts: cell.attempts,
    ok: cell.ok,
    valid: cell.valid,
    failed: cell.failed,
    infra: cell.infra,
    infraShare: cell.infraShare,
    byKind: cell.byKind ?? {},
    refusals,
    structural: (cell.failed ?? 0) - refusals,
    refusalCategories: cell.refusalCategories ?? {},
    costUSD: cell.costUSDTotal ?? null,
    outputTokens: ok.map((d) => d.outputTokens).filter((x) => typeof x === 'number'),
    thinkingTokens: ok.map((d) => d.thinkingTokens).filter((x) => typeof x === 'number'),
    draftCosts: current.map((d) => d.costUSD).filter((x) => typeof x === 'number'),
    failures: current.filter((d) => d.status === 'failed').map((d) => ({ draw: d.draw, kind: d.kind, category: d.category, message: d.message })),
    okDraws: ok.map((d) => ({ draw: d.draw, path: path.join(runDir, cell.language, stem, String(d.draw), cell.fixture) })),
    scores: [],
    scoreErrors: [],
  };
}

/** The arm of a one-cell run directory, or {present: false}. */
export function readArm(runDir) {
  const summary = readSummary(runDir);
  const cell = summary?.cells?.[0];
  if (!summary || !cell) return { present: false, runDir };
  return armFromCell(summary, cell, runDir);
}

/** Two arms of the same lecture and model as one: the sweep's first draw and its follow-up. */
export function mergeArms(a, b) {
  if (!a?.present) return b;
  if (!b?.present) return a;
  const add = (k) => (a[k] ?? 0) + (b[k] ?? 0);
  const attempts = add('attempts');
  return {
    ...a,
    draws: add('draws'),
    completed: add('completed'),
    notRun: add('notRun'),
    attempts,
    ok: add('ok'),
    valid: add('valid'),
    failed: add('failed'),
    infra: add('infra'),
    infraShare: attempts ? add('infra') / attempts : null,
    refusals: add('refusals'),
    structural: add('structural'),
    costUSD: add('costUSD'),
    failures: [...a.failures, ...b.failures],
  };
}

// ─── scoring ─────────────────────────────────────────────────────────────────────

/**
 * Score every successful draft of one golden, across all its arms, with score.py; the scores
 * land in each arm's `scores` (one per ok draft, in draw order) and failures in `scoreErrors`.
 */
export function scoreGolden(golden, armsByModel, { goldensDir, engine, python = 'python3' }) {
  const drafts = [];
  for (const [model, arm] of Object.entries(armsByModel)) {
    if (!arm?.present) continue;
    for (const d of arm.okDraws) drafts.push({ path: d.path, model, draw: d.draw });
  }
  if (!drafts.length) return null;
  const useLints = golden.language === 'ml' && engine && existsSync(engine.mlMetrics) && existsSync(engine.mlGlossary);
  const job = {
    id: golden.id,
    kind: golden.kind,
    language: golden.language,
    verbatimDirectives: golden.verbatimDirectives,
    dir: path.join(goldensDir, golden.id),
    drafts,
    mlMetrics: useLints ? { script: engine.mlMetrics, glossary: engine.mlGlossary } : null,
  };
  const r = spawnSync(python, ['-I', SCORE_PY, '--job', '-'], { input: JSON.stringify(job), encoding: 'utf8', maxBuffer: 64 << 20 });
  if (r.status !== 0) {
    const why = `score.py exited ${r.status}: ${(r.stderr || r.error?.message || '').trim().split('\n').slice(-1)[0]}`;
    for (const arm of Object.values(armsByModel)) if (arm?.present) arm.scoreErrors.push(why);
    return null;
  }
  const out = JSON.parse(r.stdout);
  for (const [model, arm] of Object.entries(armsByModel)) {
    if (!arm?.present) continue;
    arm.scores = out.drafts
      .filter((d) => d.model === model)
      .map((d) => ({
        draw: d.draw,
        chrf: d.chrf,
        adoption: d.adoption,
        seedForm: d.seedForm,
        neither: d.neither,
        keepEnglishShare: d.keepEnglishShare,
        keepEnglishDiff: d.keepEnglishDiff,
        lintTotal: d.lints?.lintTotal ?? null,
        lintFail: d.lints?.fail ?? null,
        errors: d.errors ?? [],
      }));
    if (out.errors?.length) arm.scoreErrors.push(...out.errors);
  }
  return out;
}

// ─── sweep ───────────────────────────────────────────────────────────────────────

/** owner/name, with QuantEcon as the default owner. */
export const sweepRepo = (name) => (name.includes('/') ? name : `QuantEcon/${name}`);

/**
 * List a source repository's lectures at its main sha: the tree for sizes, `_toc.yml` for which
 * files are lectures. Lectures in subdirectories are skipped (rate-check's --fixtures takes
 * plain file names), and named in `skipped`.
 */
export async function listLectures(repo, { fetchImpl = globalThis.fetch } = {}) {
  const get = async (url, as = 'json') => {
    const res = await fetchImpl(url, { headers: { 'User-Agent': 'model-eval', Accept: as === 'json' ? 'application/vnd.github+json' : '*/*' } });
    if (!res.ok) throw new Error(`GET ${url}: HTTP ${res.status}`);
    return as === 'json' ? res.json() : res.text();
  };
  const commit = await get(`https://api.github.com/repos/${repo}/commits/main`);
  const sha = commit.sha;
  if (!/^[0-9a-f]{40}$/.test(sha ?? '')) throw new Error(`${repo}: no sha for main`);
  const tree = await get(`https://api.github.com/repos/${repo}/git/trees/${sha}?recursive=1`);
  if (tree.truncated) throw new Error(`${repo}: the tree listing is truncated`);
  const blobs = new Map(tree.tree.filter((t) => t.type === 'blob').map((t) => [t.path, t.size]));
  const tocPath = ['lectures/_toc.yml', '_toc.yml'].find((p) => blobs.has(p));
  if (!tocPath) throw new Error(`${repo}: no _toc.yml at lectures/ or the root`);
  const toc = parseYaml(await get(`https://raw.githubusercontent.com/${repo}/${sha}/${tocPath}`, 'text'));
  const base = path.posix.dirname(tocPath);
  const files = [];
  const collect = (node) => {
    if (Array.isArray(node)) node.forEach(collect);
    else if (node && typeof node === 'object') {
      for (const [k, v] of Object.entries(node)) {
        if ((k === 'file' || k === 'root') && typeof v === 'string') files.push(v);
        else collect(v);
      }
    }
  };
  collect(toc);
  const lectures = [];
  const skipped = [];
  for (const f of [...new Set(files)]) {
    const rel = f.endsWith('.md') ? f : `${f}.md`;
    const full = base === '.' ? rel : `${base}/${rel}`;
    if (rel.includes('/')) skipped.push(`${full} (in a subdirectory)`);
    else if (!blobs.has(full)) skipped.push(`${full} (not a .md file in the tree)`);
    else lectures.push({ path: full, name: path.posix.basename(full), bytes: blobs.get(full) });
  }
  return { repo, sha, tocPath, lectures, skipped };
}

/** Download a listed repository's lectures into `dir`, checking each size; keeps files present. */
export async function downloadLectures(listing, dir, { fetchImpl = globalThis.fetch } = {}) {
  mkdirSync(dir, { recursive: true });
  for (const l of listing.lectures) {
    const file = path.join(dir, l.name);
    if (existsSync(file) && statSync(file).size === l.bytes) continue;
    const url = `https://raw.githubusercontent.com/${listing.repo}/${listing.sha}/${l.path}`;
    const res = await fetchImpl(url, { headers: { 'User-Agent': 'model-eval' } });
    if (!res.ok) throw new Error(`GET ${url}: HTTP ${res.status}`);
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length !== l.bytes) throw new Error(`${url}: ${buf.length} bytes, the tree says ${l.bytes}`);
    writeFileSync(file, buf);
  }
}
