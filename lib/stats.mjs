/**
 * stats.mjs — the statistics model-eval's rules use. Pure ESM, no dependencies.
 *
 * The first part is copied from action-translation's tool-test-action-on-github/lib/stats.mjs
 * (last changed in 482b4d9, read at 241fc37): wilson, fisherExact and mhRiskDifference, with the
 * internals they need, unchanged but for the dropped exports. Copied rather than imported so that
 * the rules and their tests run without an engine checkout. Its doctrine holds here too: every
 * 2×2 table is [[a, b], [c, d]] with ROWS the arms (candidate first) and COLUMNS (failures,
 * successes), so `greater` and `upperOneSided` read "candidate worse".
 *
 * The second part is model-eval's own: Student's t distribution (for the Welch–Satterthwaite
 * non-inferiority bound), the normal quantile, and the Welch bound itself.
 */

// ═══ copied from action-translation tool-test-action-on-github/lib/stats.mjs ═══════════════════

const LOG_FACTORIAL = [0];

/** ln(n!), from a cached running sum (exact enough for n up to ~1e6). */
function logFactorial(n) {
  if (!Number.isInteger(n) || n < 0) throw new RangeError(`logFactorial: bad argument ${n}`);
  for (let i = LOG_FACTORIAL.length; i <= n; i++) {
    LOG_FACTORIAL.push(LOG_FACTORIAL[i - 1] + Math.log(i));
  }
  return LOG_FACTORIAL[n];
}

function logChoose(n, k) {
  return logFactorial(n) - logFactorial(k) - logFactorial(n - k);
}

function assertCounts(name, values) {
  for (const v of values) {
    if (!Number.isInteger(v) || v < 0) {
      throw new RangeError(
        `${name}: counts must be non-negative integers, got ${values.join(', ')}`
      );
    }
  }
}

/** A 2×2 table given as [[a, b], [c, d]] → [a, b, c, d], validated. */
function unpackTable(name, table) {
  if (
    !Array.isArray(table) ||
    table.length !== 2 ||
    !table.every((r) => Array.isArray(r) && r.length === 2)
  ) {
    throw new TypeError(`${name}: each stratum must be [[a, b], [c, d]]`);
  }
  const cells = [table[0][0], table[0][1], table[1][0], table[1][1]];
  assertCounts(name, cells);
  return cells;
}

/**
 * The conditional distribution of a (row-1 failures) given the margins: hypergeometric with
 * row totals n1, n2 and column total m. Computed in log space and normalised by its own sum,
 * so a pooled table of hundreds of draws neither overflows nor underflows.
 */
function hypergeometric(n1, n2, m) {
  const lo = Math.max(0, m - n2);
  const hi = Math.min(n1, m);
  const logs = [];
  let max = -Infinity;
  for (let k = lo; k <= hi; k++) {
    const l = logChoose(n1, k) + logChoose(n2, m - k);
    logs.push(l);
    if (l > max) max = l;
  }
  const weights = logs.map((l) => Math.exp(l - max));
  const total = weights.reduce((s, w) => s + w, 0);
  return { lo, pmf: weights.map((w) => w / total) };
}

/** R's tolerance for "as or less likely than observed" (fisher.test's relErr). */
const REL_ERR = 1 + 1e-7;

/** Tail sums and the minimum-likelihood two-sided p of a discrete distribution at `observed`. */
function discreteTests(lo, pmf, observed) {
  const pObs = pmf[observed - lo];
  let greater = 0;
  let less = 0;
  let twoSided = 0;
  pmf.forEach((p, i) => {
    const k = lo + i;
    if (k >= observed) greater += p;
    if (k <= observed) less += p;
    if (p <= pObs * REL_ERR) twoSided += p;
  });
  return {
    twoSided: Math.min(1, twoSided),
    greater: Math.min(1, greater),
    less: Math.min(1, less),
  };
}

/** Standard normal Φ(x) by Marsaglia's series (2004); accurate where |x| ≤ 3. */
function phiSeries(x) {
  let s = x;
  let t = 0;
  let b = x;
  const q = x * x;
  let i = 1;
  while (s !== t) {
    t = s;
    i += 2;
    b *= q / i;
    s = t + b;
  }
  return 0.5 + s * Math.exp(-0.5 * q - 0.91893853320467274178);
}

/** Standard normal upper tail P(Z ≥ z), with relative accuracy in the far tail too. */
export function normalSf(z) {
  if (Number.isNaN(z)) return NaN;
  if (z < 0) return 1 - normalSf(-z);
  if (z <= 3) return phiSeries(-z);
  // Mills ratio by its continued fraction, evaluated backwards: sf(z) = φ(z) / (z + 1/(z + 2/(z + …))).
  let f = z;
  for (let k = 300; k >= 1; k--) f = z + k / f;
  return Math.exp(-0.5 * z * z - 0.91893853320467274178) / f;
}

/**
 * Wilson score interval for k successes (or failures) in n trials. n = 0 carries no
 * information: {lo: 0, hi: 1}.
 */
export function wilson(k, n, z = 1.959964) {
  assertCounts('wilson', [k, n]);
  if (k > n) throw new RangeError(`wilson: k (${k}) exceeds n (${n})`);
  if (n === 0) return { lo: 0, hi: 1 };
  const p = k / n;
  const z2 = z * z;
  const den = 1 + z2 / n;
  const centre = p + z2 / (2 * n);
  const half = z * Math.sqrt((p * (1 - p)) / n + z2 / (4 * n * n));
  return { lo: Math.max(0, (centre - half) / den), hi: Math.min(1, (centre + half) / den) };
}

/**
 * Fisher's exact test for [[a, b], [c, d]] (rows = arms, columns = failures/successes).
 *   greater  = P(row-1 failures ≥ a | margins) — one-sided "row 1 worse"
 *   less     = P(row-1 failures ≤ a | margins)
 *   twoSided = sum of P(x) over every x no more likely than the observed table
 *              (R's convention, relative tolerance 1e-7), capped at 1
 */
export function fisherExact(a, b, c, d) {
  assertCounts('fisherExact', [a, b, c, d]);
  const { lo, pmf } = hypergeometric(a + b, c + d, a + c);
  return discreteTests(lo, pmf, a);
}

/**
 * Mantel–Haenszel risk difference (candidate minus baseline) with the Sato, Greenland and
 * Robins (1989) variance, which holds both for many small strata and for a few large ones
 * (the formula metafor's rma.mh uses). For a non-inferiority reading, compare
 * `upperOneSided` (the one-sided 95% upper bound by default) with a margin fixed in advance.
 * The variance is zero when no stratum has a failure, so such data are `informative: false`
 * and give no bound worth reading.
 */
export function mhRiskDifference(tables, { zTwoSided = 1.959964, zOneSided = 1.6448536 } = {}) {
  let num = 0;
  let den = 0;
  let p = 0;
  let q = 0;
  let events = 0;
  let strataUsed = 0;
  let strataSkipped = 0;
  for (const table of tables) {
    const [a, b, c, d] = unpackTable('mhRiskDifference', table);
    const n1 = a + b;
    const n2 = c + d;
    const total = n1 + n2;
    if (n1 === 0 || n2 === 0) {
      strataSkipped++;
      continue;
    }
    num += (a * n2) / total - (c * n1) / total;
    den += (n1 * n2) / total;
    p +=
      c * (n1 / total) ** 2 - a * (n2 / total) ** 2 + ((n1 / total) * (n2 / total) * (n2 - n1)) / 2;
    q += (a * (n2 - c)) / total + (c * (n1 - a)) / total;
    events += a + c;
    strataUsed++;
  }
  if (strataUsed === 0) {
    return {
      rd: null,
      se: null,
      lo: null,
      hi: null,
      upperOneSided: null,
      strataUsed,
      strataSkipped,
      informative: false,
    };
  }
  const rd = num / den;
  const se = Math.sqrt(Math.max(0, (rd * p + q / 2) / (den * den)));
  return {
    rd,
    se,
    lo: rd - zTwoSided * se,
    hi: rd + zTwoSided * se,
    upperOneSided: rd + zOneSided * se,
    strataUsed,
    strataSkipped,
    informative: events > 0,
  };
}

// ═══ model-eval's own ═════════════════════════════════════════════════════════════════════════

/** ln Γ(x) for x > 0, Lanczos (g = 7, n = 9); relative error below 1e-15 for x ≥ 0.5. */
function logGamma(x) {
  const c = [
    0.99999999999980993, 676.5203681218851, -1259.1392167224028, 771.32342877765313,
    -176.61503916999185, 12.507343278686905, -0.13857109526572012, 9.9843695780195716e-6,
    1.5056327351493116e-7,
  ];
  if (x < 0.5) return Math.log(Math.PI / Math.sin(Math.PI * x)) - logGamma(1 - x);
  const y = x - 1;
  let a = c[0];
  const t = y + 7.5;
  for (let i = 1; i < 9; i++) a += c[i] / (y + i);
  return 0.5 * Math.log(2 * Math.PI) + (y + 0.5) * Math.log(t) - t + Math.log(a);
}

/** The continued fraction of the regularised incomplete beta (modified Lentz). */
function betaContinuedFraction(x, a, b) {
  const tiny = 1e-300;
  let c = 1;
  let d = 1 - ((a + b) * x) / (a + 1);
  if (Math.abs(d) < tiny) d = tiny;
  d = 1 / d;
  let h = d;
  for (let m = 1; m <= 500; m++) {
    const m2 = 2 * m;
    let aa = (m * (b - m) * x) / ((a + m2 - 1) * (a + m2));
    d = 1 + aa * d;
    if (Math.abs(d) < tiny) d = tiny;
    c = 1 + aa / c;
    if (Math.abs(c) < tiny) c = tiny;
    d = 1 / d;
    h *= d * c;
    aa = (-(a + m) * (a + b + m) * x) / ((a + m2) * (a + m2 + 1));
    d = 1 + aa * d;
    if (Math.abs(d) < tiny) d = tiny;
    c = 1 + aa / c;
    if (Math.abs(c) < tiny) c = tiny;
    d = 1 / d;
    const delta = d * c;
    h *= delta;
    if (Math.abs(delta - 1) < 1e-15) break;
  }
  return h;
}

/** The regularised incomplete beta I_x(a, b). */
function incompleteBeta(x, a, b) {
  if (x <= 0) return 0;
  if (x >= 1) return 1;
  const front = Math.exp(
    logGamma(a + b) - logGamma(a) - logGamma(b) + a * Math.log(x) + b * Math.log(1 - x)
  );
  if (x < (a + 1) / (a + b + 2)) return (front * betaContinuedFraction(x, a, b)) / a;
  return 1 - (front * betaContinuedFraction(1 - x, b, a)) / b;
}

/** Student's t upper tail P(T ≥ t) on df degrees of freedom (df > 0, not necessarily whole). */
export function studentTSf(t, df) {
  if (!(df > 0)) throw new RangeError(`studentTSf: df must be positive, got ${df}`);
  if (df === Infinity) return normalSf(t);
  const tail = 0.5 * incompleteBeta(df / (df + t * t), df / 2, 0.5);
  return t >= 0 ? tail : 1 - tail;
}

/** The q-quantile of the standard normal (bisection on normalSf; |error| < 1e-12). */
export function normalQuantile(q) {
  if (!(q > 0 && q < 1)) throw new RangeError(`normalQuantile: q must be in (0, 1), got ${q}`);
  let lo = -40;
  let hi = 40;
  for (let i = 0; i < 200 && hi - lo > 1e-13; i++) {
    const mid = (lo + hi) / 2;
    if (1 - normalSf(mid) < q) lo = mid;
    else hi = mid;
  }
  return (lo + hi) / 2;
}

/** The q-quantile of Student's t on df degrees of freedom (bisection; |error| < 1e-10). */
export function studentTQuantile(q, df) {
  if (!(q > 0 && q < 1)) throw new RangeError(`studentTQuantile: q must be in (0, 1), got ${q}`);
  if (df === Infinity) return normalQuantile(q);
  if (q < 0.5) return -studentTQuantile(1 - q, df);
  let lo = 0;
  let hi = 1;
  while (1 - studentTSf(hi, df) < q) hi *= 2;
  for (let i = 0; i < 300 && hi - lo > 1e-11; i++) {
    const mid = (lo + hi) / 2;
    if (1 - studentTSf(mid, df) < q) lo = mid;
    else hi = mid;
  }
  return (lo + hi) / 2;
}

/** Sample mean and variance (n − 1 denominator); variance null below two values. */
export function meanVar(xs) {
  const n = xs.length;
  if (n === 0) return { n, mean: null, variance: null };
  const mean = xs.reduce((s, x) => s + x, 0) / n;
  if (n < 2) return { n, mean, variance: null };
  const variance = xs.reduce((s, x) => s + (x - mean) ** 2, 0) / (n - 1);
  return { n, mean, variance };
}

/**
 * The Welch–Satterthwaite one-sided upper bound on D, the mean over strata (goldens) of the
 * difference between two arms' means, each stratum weighted equally:
 *
 *     D      = (1/G) Σ_g (x̄_g − ȳ_g)
 *     Var D  = (1/G²) Σ_g (s²_xg / n_xg + s²_yg / n_yg)
 *     df     = (Σ v)² / Σ (v² / (n − 1)),  over the 2G variance terms v = s²/n
 *     upper  = D + t_{level, df} · √Var D
 *
 * Draws are the replicates and goldens are fixed strata, so one golden is enough (the ml hand
 * golden is alone in its kind). Each stratum needs at least two values per arm: a stratum short
 * of that is reported in `short` and the bound is null. All-zero variance gives se 0 and df null,
 * and then upper = D.
 * @param strata [{x: number[], y: number[]}] — x the arm under test, y the reference
 */
/**
 * Newcombe's hybrid score bound on p1 − p2 (his method 10), one-sided upper at z:
 * (p1 − p2) + √((u1 − p1)² + (p2 − l2)²), with u1 the Wilson upper bound of p1 and l2 the
 * Wilson lower bound of p2. With no events in either arm it is p1's Wilson upper bound.
 */
export function newcombeUpper(k1, n1, k2, n2, z = 1.6448536) {
  const p1 = k1 / n1;
  const p2 = k2 / n2;
  const u1 = wilson(k1, n1, z).hi;
  const l2 = wilson(k2, n2, z).lo;
  return p1 - p2 + Math.sqrt((u1 - p1) ** 2 + (p2 - l2) ** 2);
}

export function welchUpperBound(strata, { level = 0.95 } = {}) {
  const short = [];
  let sumDiff = 0;
  let sumV = 0;
  let sumDfDen = 0;
  strata.forEach((s, i) => {
    const x = meanVar(s.x);
    const y = meanVar(s.y);
    if (x.n < 2 || y.n < 2) {
      short.push(i);
      return;
    }
    sumDiff += x.mean - y.mean;
    const vx = x.variance / x.n;
    const vy = y.variance / y.n;
    sumV += vx + vy;
    sumDfDen += (vx * vx) / (x.n - 1) + (vy * vy) / (y.n - 1);
  });
  const G = strata.length;
  if (G === 0 || short.length) return { d: null, se: null, df: null, t: null, upper: null, short };
  const d = sumDiff / G;
  const se = Math.sqrt(sumV) / G;
  if (se === 0) return { d, se: 0, df: null, t: null, upper: d, short };
  const df = (sumV * sumV) / sumDfDen;
  const t = studentTQuantile(level, df);
  return { d, se, df, t, upper: d + t * se, short };
}
