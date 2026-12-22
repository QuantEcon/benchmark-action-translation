// The engine under test: a built action-translation checkout. model-eval reads its prices and
// request policies from dist/ (never from a table of its own), runs its rate-check, and checks
// that its CLI writes the report every verdict is read from.
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export class EngineError extends Error {}

/**
 * Load an engine checkout. Throws EngineError when it is not a built action-translation tree.
 * @returns {{dir, sha, version, defaultModel, priceFor, requestPolicyFor, maxTokensFor,
 *            rateCheck, cli, mlMetrics, mlGlossary}}
 */
export async function loadEngine(dir) {
  const root = path.resolve(dir);
  const need = (rel) => {
    const p = path.join(root, rel);
    if (!existsSync(p)) throw new EngineError(`${root} is not a built action-translation checkout: no ${rel}`);
    return p;
  };
  const pkg = JSON.parse(readFileSync(need('package.json'), 'utf8'));
  const pricing = await import(pathToFileURL(need('dist/model-pricing.js')).href);
  let models;
  try {
    models = await import(pathToFileURL(need('dist/models.js')).href);
  } catch (e) {
    if (e instanceof EngineError) throw e;
    throw new EngineError(`cannot load ${root}/dist/models.js (is the engine's npm install done?): ${e.message}`);
  }
  for (const [mod, name] of [[pricing, 'priceFor'], [models, 'requestPolicyFor'], [models, 'maxTokensFor']]) {
    if (typeof mod[name] !== 'function') throw new EngineError(`${root}/dist does not export ${name}`);
  }
  // The sha only when the engine is the top of its own checkout (not a directory inside another).
  const git = spawnSync('git', ['-C', root, 'rev-parse', '--show-toplevel', 'HEAD'], { encoding: 'utf8' });
  const [top, head] = git.status === 0 ? git.stdout.trim().split('\n') : [];
  const sha = top && realpathSync(top) === realpathSync(root) ? head : null;
  return {
    dir: root,
    sha,
    version: pkg.version ?? null,
    defaultModel: models.DEFAULT_CLAUDE_MODEL ?? null,
    priceFor: (m) => pricing.priceFor(m) ?? null,
    requestPolicyFor: (m) => models.requestPolicyFor(m),
    maxTokensFor: (m, op) => models.maxTokensFor(m, op),
    rateCheck: path.join(root, 'tool-test-action-on-github', 'rate-check.sh'),
    cli: path.join(root, 'dist', 'cli', 'index.js'),
    mlMetrics: path.join(root, 'experiments', 'ml-benchmark', 'scripts', 'ml_metrics.py'),
    mlGlossary: path.join(root, 'glossary', 'ml.json'),
  };
}

/**
 * What a billed run needs beyond --plan: rate-check, a CLI whose init writes --report-json,
 * and ml_metrics.py when ml is evaluated. Returns a list of problems (empty when ready).
 */
export function preflight(engine, { languages = [] } = {}) {
  const problems = [];
  if (!existsSync(engine.rateCheck)) problems.push(`no rate-check at ${engine.rateCheck}`);
  if (!existsSync(engine.cli)) problems.push(`no built CLI at ${engine.cli} (run npm run build in the engine)`);
  else {
    const help = spawnSync(process.execPath, [engine.cli, 'init', '--help'], { encoding: 'utf8', cwd: engine.dir });
    if (!/--report-json/.test(`${help.stdout}${help.stderr}`)) {
      problems.push('the engine CLI has no init --report-json (#395 or later is needed)');
    }
  }
  if (languages.includes('ml')) {
    if (!existsSync(engine.mlMetrics)) problems.push(`no ml_metrics.py at ${engine.mlMetrics}`);
    if (!existsSync(engine.mlGlossary)) problems.push(`no ml glossary at ${engine.mlGlossary}`);
  }
  return problems;
}
