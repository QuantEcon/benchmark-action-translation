#!/usr/bin/env python3
"""Score translation drafts of one golden against its references. Stdlib only; run with python3 -I.

    python3 -I lib/score.py --job JOB.json     (or --job - to read the job from stdin)
    python3 -I lib/score.py --self-test

A job is one golden and its drafts:

    {"id": "ml-functions", "kind": "post-edited", "language": "ml", "verbatimDirectives": true,
     "dir": "<root>/goldens/ml-functions",           # source.md, gold.md, seed.md, editorOnly.md
     "drafts": [{"path": "...", "model": "...", "draw": 1}, ...],
     "mlMetrics": {"script": ".../ml_metrics.py", "glossary": ".../glossary/ml.json"} | null}

The output, on stdout, is one JSON object (schema golden-score/1):

    {"schema": "golden-score/1", "id", "kind", "sites", "sitesDropped", "sectionsAligned",
     "gold": {"keepEnglishShare"}, "errors": [...],
     "drafts": [{"path", "model", "draw", "chrf", "adoption", "seedForm", "neither",
                 "keepEnglishShare", "keepEnglishDiff", "lints", "errors"}]}

A metric that does not apply to the golden is null. A metric that applies but could not be
scored is null too, with the reason in the draft's (or the golden's) `errors`: the rules read
that as missing data, which never passes.

Every text metric reads prose: the text a translator should translate. `prose()` walks the
document the way the engine's typography pass does (src/typography.ts at action-translation
241fc37): front matter, fenced code and any fence whose directive is not a prose directive,
`$$` display math (opened by a line that starts with `$$`, closed by the next odd count of
delimiters; a one-line `$$...$$` is dropped alone, and a mid-line `$$` in prose opens nothing),
type-1 HTML blocks, directive option lines,
target anchors, cell breaks and `%` comments are dropped. With verbatim directives (ml), the
exercise family ({exercise}, {hint}, {solution} and the gated {exercise-start}...{exercise-end},
{solution-start}...{solution-end}) is dropped whole, outermost region only, as the engine's
src/verbatim-directives.ts finds it: the engine restores those regions to English.

Metrics:
- chrF: character 6-grams, beta 2, whitespace removed, sacrebleu's effective-order average,
  over the whole document's prose. U+00A0 and U+202F become spaces first.
- adoption (post-edited): edit sites are the word-level difflib opcodes between the seed's and
  the gold's prose, section by section (sections split at headings). Whitespace-only edits and
  edits in dropped regions cannot appear (whitespace is not a token; the regions are not prose).
  Dropped: sites our own normalisation introduced (gold spans the editorOnly -> gold diff
  touches) and punctuation-only edits, except in ml a change of '.', ':' or a comma after -ഉം,
  which the ml editor treats as corrections. Each site is looked for in the draft's same
  section, gold fragment and seed fragment each with up to 2 tokens of its own side's context:
  at the widest context at which either form is found, gold-form = gold found and seed not,
  seed-form = the reverse, neither = otherwise; the context shrinks (2, 1, 0) only while
  neither form is found, and an empty fragment needs at least 1 token of context.
  adoption = gold-form / sites; a draft that dropped the text scores neither, never dropped.
- keepEnglishShare (ml): per prose paragraph (headings excluded), Malayalam letters
  (U+0D00-U+0D7F) over Malayalam plus Latin letters; the mean over paragraphs with letters.
  It is the Malayalam share, as ml_metrics.py's script ratio. keepEnglishDiff = |draft - gold|.
- lints (ml): ml_metrics.py --json, summarised; reported, never gating.
"""

import argparse
import difflib
import json
import os
import re
import subprocess
import sys
import unicodedata
from collections import Counter
from typing import Dict, List, Optional, Tuple

SCHEMA = "golden-score/1"

# ─── prose ─────────────────────────────────────────────────────────────────────

# src/typography.ts PROSE_DIRECTIVES at action-translation 241fc37: a fence whose directive is
# listed holds prose; any other fence is literal (code, math, raw, figures, tables, ...).
PROSE_DIRECTIVES = {
    "admonition", "attention", "caution", "danger", "error", "hint", "important", "note",
    "seealso", "tip", "warning", "exercise", "exercise-start", "exercise-end", "solution",
    "solution-start", "solution-end", "epigraph", "margin", "sidebar", "topic", "card",
    "grid-item-card", "proof", "theorem", "lemma", "corollary", "definition", "remark",
    "conjecture",
}
# src/verbatim-directives.ts: the exercise family the engine restores to English (ml).
SIMPLE_FAMILY = {"exercise", "hint", "solution"}
GATED_FAMILY = {"exercise-start": "exercise-end", "solution-start": "solution-end"}

FENCE = re.compile(r"^(\s{0,3})(`{3,}|~{3,}|:{3,})\s*(.*?)\s*$")
DIRECTIVE = re.compile(r"^\{([\w:+.-]+)\}")
OPTION = re.compile(r"^\s*:[a-zA-Z][\w-]*:")
HTML_OPEN = re.compile(r"^\s*<(script|pre|style|textarea)(?=[\s>]|$)", re.I)
ANCHOR = re.compile(r"^\s*\([\w:.\-]+\)=\s*$")
CELL_BREAK = re.compile(r"^\s*\+\+\+")
COMMENT = re.compile(r"^\s*%")
HEADING = re.compile(r"^\s{0,3}(#{1,6})\s+(.*?)\s*#*\s*$")


class Fence(object):
    __slots__ = ("marker", "prose", "name")

    def __init__(self, marker, prose, name):
        self.marker, self.prose, self.name = marker, prose, name


class Region(object):
    __slots__ = ("depth", "end_name")

    def __init__(self, depth, end_name):
        self.depth, self.end_name = depth, end_name


def prose(text, verbatim=False):
    # type: (str, bool) -> List[Tuple[str, str]]
    """The document's prose as (kind, text) lines: kind 'h' (a heading, its text without the
    #s), 'p' (a prose line) or 'b' (a blank line, kept so that paragraphs can be split)."""
    lines = text.replace("\r\n", "\n").split("\n")
    out = []  # type: List[Tuple[str, str]]
    stack = []  # type: List[Fence]
    region = None  # type: Optional[Region]
    in_front = False
    in_math = False
    awaiting_options = False
    in_yaml_options = False
    html_closer = None
    for i, line in enumerate(lines):
        if i == 0 and line.strip() == "---":
            in_front = True
            continue
        if in_front:
            if line.strip() == "---":
                in_front = False
            continue
        top = stack[-1] if stack else None
        m = FENCE.match(line)
        if html_closer is not None:
            if html_closer.search(line):
                html_closer = None
                continue
            if not _closes(m, top):
                continue
            html_closer = None
        # Inside a literal fence only its closer counts.
        if top is not None and not top.prose:
            if _closes(m, top):
                stack.pop()
                region = _after_pop(region, stack, top)
            continue
        if in_yaml_options:
            if line.strip() == "---":
                in_yaml_options = False
            continue
        delims = line.count("$$")
        if in_math:
            if delims % 2:
                in_math = False
            continue
        if line.lstrip().startswith("$$"):
            in_math = delims % 2 == 1
            continue
        if m:
            if _closes(m, top):
                stack.pop()
                region = _after_pop(region, stack, top)
                awaiting_options = False
                continue
            dm = DIRECTIVE.match(m.group(3))
            name = dm.group(1).lower() if dm else None
            is_prose = name in PROSE_DIRECTIVES
            if verbatim and region is None and name is not None:
                if name in SIMPLE_FAMILY:
                    region = Region(len(stack), None)
                elif name in GATED_FAMILY:
                    region = Region(len(stack), GATED_FAMILY[name])
            stack.append(Fence(m.group(2), is_prose, name))
            awaiting_options = is_prose
            continue
        if awaiting_options and stack:
            if OPTION.match(line) or not line.strip():
                continue
            if line.strip() == "---":
                in_yaml_options = True
                awaiting_options = False
                continue
            awaiting_options = False
        h = HTML_OPEN.match(line)
        if h:
            closer = re.compile(r"</%s>" % h.group(1), re.I)
            if not closer.search(line):
                html_closer = closer
            continue
        if region is not None:
            continue
        if not line.strip():
            out.append(("b", ""))
            continue
        if ANCHOR.match(line) or CELL_BREAK.match(line) or COMMENT.match(line):
            continue
        hm = HEADING.match(line)
        if hm:
            out.append(("h", hm.group(2)))
        else:
            out.append(("p", line.strip()))
    return out


def _closes(m, top):
    return bool(m and top is not None and not m.group(3)
                and m.group(2)[0] == top.marker[0] and len(m.group(2)) >= len(top.marker))


def _after_pop(region, stack, popped):
    """An open exercise-family region ends when a pop returns to its depth (gated ones only on
    the fence of their -end directive)."""
    if region is not None and len(stack) == region.depth:
        if region.end_name is None or popped.name == region.end_name:
            return None
    return region


def normalise(text):
    return text.replace("\u00a0", " ").replace("\u202f", " ")


def prose_text(lines):
    return "\n".join(t for k, t in lines if k != "b")


def tokens(text):
    return normalise(text).split()


def sections(lines):
    """Token lists, one per section: before the first heading, then one per heading (the
    heading's own text included)."""
    secs = [[]]  # type: List[List[str]]
    for kind, text in lines:
        if kind == "h":
            secs.append(tokens(text))
        elif kind == "p":
            secs[-1].extend(tokens(text))
    return secs


# ─── chrF ──────────────────────────────────────────────────────────────────────

def chrf(hyp, ref, order=6, beta=2.0):
    # type: (str, str, int, float) -> float
    """sacrebleu's CHRF(char_order=6, word_order=0, beta=2), whitespace removed, on one segment."""
    hyp = "".join(normalise(hyp).split())
    ref = "".join(normalise(ref).split())
    eps = 1e-16
    factor = beta ** 2
    avg_p = avg_r = 0.0
    effective = 0
    for n in range(1, order + 1):
        h = Counter(hyp[i:i + n] for i in range(len(hyp) - n + 1))
        r = Counter(ref[i:i + n] for i in range(len(ref) - n + 1))
        nh, nr = sum(h.values()), sum(r.values())
        match = sum((h & r).values())
        avg_p += match / nh if nh else eps
        avg_r += match / nr if nr else eps
        if nh and nr:
            effective += 1
    if effective == 0:
        return 0.0
    avg_p /= effective
    avg_r /= effective
    if avg_p + avg_r == 0:
        return 0.0
    return 100.0 * (1 + factor) * avg_p * avg_r / (factor * avg_p + avg_r)


# ─── adoption ──────────────────────────────────────────────────────────────────

def _punct(text):
    return Counter(ch for ch in text if unicodedata.category(ch).startswith("P"))


def _letters(text):
    return "".join(ch for ch in text if not unicodedata.category(ch).startswith("P")).split()


def _overlaps(a1, a2, b1, b2):
    if a1 == a2 or b1 == b2:
        return b1 <= a2 and a1 <= b2
    return max(a1, b1) < min(a2, b2)


def edit_sites(seed, gold, editor=None, language=""):
    """Sites between seed and gold prose, and why the rest were dropped. Each site is
    (unit, i1, i2, j1, j2), where unit indexes the units returned with them: sections when seed,
    gold and editorOnly have as many, else one unit holding each whole document."""
    s_secs, g_secs = sections(seed), sections(gold)
    e_secs = sections(editor) if editor is not None else None
    aligned = len(s_secs) == len(g_secs) and (e_secs is None or len(e_secs) == len(g_secs))
    if not aligned:
        s_secs = [sum(s_secs, [])]
        g_secs = [sum(g_secs, [])]
        e_secs = [sum(e_secs, [])] if e_secs is not None else None
    sites = []
    dropped = {"normalisation": 0, "punctuation": 0}
    for u, (a, b) in enumerate(zip(s_secs, g_secs)):
        norm = []
        if e_secs is not None:
            sm = difflib.SequenceMatcher(None, e_secs[u], b, autojunk=False)
            norm = [(j1, j2) for tag, _, _, j1, j2 in sm.get_opcodes() if tag != "equal"]
        sm = difflib.SequenceMatcher(None, a, b, autojunk=False)
        for tag, i1, i2, j1, j2 in sm.get_opcodes():
            if tag == "equal":
                continue
            if any(_overlaps(j1, j2, n1, n2) for n1, n2 in norm):
                dropped["normalisation"] += 1
                continue
            seed_frag, gold_frag = " ".join(a[i1:i2]), " ".join(b[j1:j2])
            if _letters(seed_frag) == _letters(gold_frag):
                changed = set((_punct(gold_frag) - _punct(seed_frag)) + (_punct(seed_frag) - _punct(gold_frag)))
                correction = language == "ml" and (
                    "." in changed or ":" in changed
                    or ("," in changed and re.search("[\u0d09\u0d41]\u0d02\\s*,", gold_frag + "\n" + seed_frag)))
                if not correction:
                    dropped["punctuation"] += 1
                    continue
            sites.append((u, i1, i2, j1, j2))
    return sites, dropped, aligned, s_secs, g_secs


def _contains(window, frag):
    if not frag:
        return False
    return (" " + " ".join(frag) + " ") in window


def _found(window, side, k1, k2, c):
    if k1 == k2 and c == 0:
        return False
    return _contains(window, side[max(0, k1 - c):k1] + side[k1:k2] + side[k2:k2 + c])


def classify(sites, s_secs, g_secs, draft_lines, aligned):
    """(gold-form, seed-form, neither) counts for one draft."""
    d_secs = sections(draft_lines)
    whole = " " + " ".join(sum(d_secs, [])) + " "
    per_section = aligned and len(d_secs) == len(g_secs)
    windows = [" " + " ".join(s) + " " for s in d_secs] if per_section else None
    counts = [0, 0, 0]
    for u, i1, i2, j1, j2 in sites:
        window = windows[u] if windows else whole
        verdict = 2
        for c in (2, 1, 0):
            g = _found(window, g_secs[u], j1, j2, c)
            s = _found(window, s_secs[u], i1, i2, c)
            if g or s:
                verdict = 0 if g and not s else 1 if s and not g else 2
                break
        counts[verdict] += 1
    return counts


# ─── keep-English (ml) ─────────────────────────────────────────────────────────

MALAYALAM = re.compile("[\u0d00-\u0d7f]")
LATIN = re.compile("[A-Za-z]")


def malayalam_share(lines):
    # type: (List[Tuple[str, str]]) -> Optional[float]
    ratios = []
    para = []  # type: List[str]

    def flush():
        if para:
            text = " ".join(para)
            ml, la = len(MALAYALAM.findall(text)), len(LATIN.findall(text))
            if ml + la:
                ratios.append(ml / (ml + la))
            del para[:]

    for kind, text in lines:
        if kind == "p":
            para.append(text)
        else:
            flush()
    flush()
    return sum(ratios) / len(ratios) if ratios else None


# ─── ml lints ──────────────────────────────────────────────────────────────────

def ml_lints(cfg, draft, source):
    """ml_metrics.py --json for one draft, summarised. It exits 1 when a FAIL gate breaches;
    that is a finding, not an error."""
    proc = subprocess.run(
        [sys.executable, "-I", cfg["script"], "--output", draft, "--source", source,
         "--glossary", cfg["glossary"], "--json"],
        stdout=subprocess.PIPE, stderr=subprocess.PIPE, universal_newlines=True, timeout=300)
    if proc.returncode not in (0, 1):
        raise RuntimeError("ml_metrics.py exited %d: %s" % (proc.returncode, proc.stderr.strip()[-300:]))
    data = json.loads(proc.stdout)
    lint = data.get("lint") or {}
    return {
        "fail": data.get("fail", []),
        "warn": data.get("warn", []),
        "lint": {k: len(v) for k, v in sorted(lint.items())},
        "lintTotal": sum(len(v) for v in lint.values()),
        "headingsIdentical": (data.get("headings") or {}).get("identical"),
        "commaSpliceRate": data.get("comma_splice_rate"),
    }


# ─── one golden ────────────────────────────────────────────────────────────────

def read(path):
    with open(path, encoding="utf-8") as fh:
        return fh.read()


def score(job):
    kind, language = job["kind"], job.get("language", "")
    verbatim = bool(job.get("verbatimDirectives"))
    d = job["dir"]
    errors = []
    gold_lines = prose(read(os.path.join(d, "gold.md")), verbatim)
    gold_text = prose_text(gold_lines)
    keep_english = language == "ml"
    gold_share = malayalam_share(gold_lines) if keep_english else None
    if keep_english and gold_share is None:
        errors.append("gold has no prose letters: keep-English cannot be scored")
    sites = dropped = None
    adoption_state = None
    if kind == "post-edited":
        seed_lines = prose(read(os.path.join(d, "seed.md")), verbatim)
        editor_path = os.path.join(d, "editorOnly.md")
        editor_lines = prose(read(editor_path), verbatim) if os.path.exists(editor_path) else None
        site_list, dropped, aligned, s_secs, g_secs = edit_sites(seed_lines, gold_lines, editor_lines, language)
        sites = len(site_list)
        adoption_state = (site_list, s_secs, g_secs, aligned)
        if not sites:
            errors.append("no edit sites between seed and gold: adoption cannot be scored")
    drafts = []
    for spec in job.get("drafts", []):
        row = {k: v for k, v in spec.items()}
        row.update({"chrf": None, "adoption": None, "seedForm": None, "neither": None,
                    "keepEnglishShare": None, "keepEnglishDiff": None, "lints": None, "errors": []})
        try:
            lines = prose(read(spec["path"]), verbatim)
        except (OSError, UnicodeDecodeError) as e:
            row["errors"].append("unreadable draft: %s" % e)
            drafts.append(row)
            continue
        row["chrf"] = round(chrf(prose_text(lines), gold_text), 4)
        if adoption_state is not None and sites:
            site_list, s_secs, g_secs, aligned = adoption_state
            g, s, n = classify(site_list, s_secs, g_secs, lines, aligned)
            row["adoption"] = round(g / sites, 6)
            row["seedForm"] = round(s / sites, 6)
            row["neither"] = round(n / sites, 6)
        if keep_english:
            share = malayalam_share(lines)
            if share is None:
                row["errors"].append("draft has no prose letters: keep-English cannot be scored")
            else:
                row["keepEnglishShare"] = round(share, 6)
                if gold_share is not None:
                    row["keepEnglishDiff"] = round(abs(share - gold_share), 6)
        if keep_english and job.get("mlMetrics"):
            try:
                row["lints"] = ml_lints(job["mlMetrics"], spec["path"], os.path.join(d, "source.md"))
            except (OSError, RuntimeError, ValueError, subprocess.TimeoutExpired) as e:
                row["errors"].append("ml lints: %s" % e)
        drafts.append(row)
    return {
        "schema": SCHEMA,
        "id": job.get("id"),
        "kind": kind,
        "language": language,
        "sites": sites,
        "sitesDropped": dropped,
        "sectionsAligned": adoption_state[3] if adoption_state else None,
        "gold": {"keepEnglishShare": round(gold_share, 6) if gold_share is not None else None},
        "errors": errors,
        "drafts": drafts,
    }


# ─── self-test ─────────────────────────────────────────────────────────────────

FIXTURE = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "test", "fixtures", "ml-archived-draft.md")


def self_test():
    checks = []

    def check(name, ok, detail=""):
        checks.append((name, bool(ok), detail))

    def near(a, b, tol=1e-6):
        return a is not None and abs(a - b) <= tol

    # chrF on known strings. "ab" vs "abc": order 1 P=1 R=2/3, order 2 P=1 R=1/2, no 3-grams in
    # the hypothesis, so effective order 2: P=1, R=7/12, F2 = 5*(7/12)/(4+7/12) = 35/55.
    check("chrF identical = 100", near(chrf("le chat noir", "le chat noir"), 100.0))
    check("chrF ignores whitespace", near(chrf("le chat", "lechat"), 100.0))
    check("chrF ab/abc = 63.6364", near(chrf("ab", "abc"), 100 * 35 / 55, 1e-9), chrf("ab", "abc"))
    check("chrF disjoint = 0", near(chrf("xyz", "abc"), 0.0))
    check("chrF empty hypothesis = 0", near(chrf("", "abc"), 0.0))
    # "abc" vs "ab": P=7/12, R=1, F2 = 5*(7/12)/(4*(7/12)+1) = 0.875; beta 2 weights recall.
    check("chrF abc/ab = 87.5 (recall weighted)", near(chrf("abc", "ab"), 87.5, 1e-9), chrf("abc", "ab"))

    # Adoption on a synthetic seed, gold and draft. Two sections. Sites: "red"->"blue" (a word),
    # "big" deleted, "very" inserted, and a punctuation-only edit dropped ("dog" -> "dog,").
    seed = "# One\n\nthe red car is big today\n\n# Two\n\na small dog runs\n"
    gold = "# One\n\nthe blue car is today\n\n# Two\n\na very small dog, runs\n"
    s_l, g_l = prose(seed), prose(gold)
    sites, dropped, aligned, s_secs, g_secs = edit_sites(s_l, g_l)
    check("adoption: 3 sites, 1 punctuation-only dropped", len(sites) == 3 and dropped["punctuation"] == 1,
          (sites, dropped))
    gold_like = prose("# One\n\nthe blue car is today\n\n# Two\n\na very small dog runs\n")
    check("adoption: a draft with every gold form scores 3/0/0",
          classify(sites, s_secs, g_secs, gold_like, aligned) == [3, 0, 0])
    check("adoption: the seed itself scores 0/3/0", classify(sites, s_secs, g_secs, s_l, aligned) == [0, 3, 0])
    english = prose("# One\n\nsomething else entirely\n\n# Two\n\nnothing here\n")
    check("adoption: unrelated text scores neither", classify(sites, s_secs, g_secs, english, aligned) == [0, 0, 3])
    dropped_para = prose("# One\n\nthe blue car is today\n\n# Two\n\n")
    check("adoption: a deleted paragraph is a miss, not dropped",
          classify(sites, s_secs, g_secs, dropped_para, aligned) == [2, 0, 1])
    # ml: a comma after -ഉം and a full stop are corrections; a quote mark is not. (difflib
    # merges adjacent edits into one site: the two -ഉം commas are one.)
    ml_seed = prose("x\n\nA-\u0d09\u0d02 B\u0d41\u0d02 C\n\nend of line\n\nsay \"q\" now\n")
    ml_gold = prose("x\n\nA-\u0d09\u0d02, B\u0d41\u0d02, C\n\nend of line.\n\nsay q now\n")
    ml_sites, ml_dropped, _, _, _ = edit_sites(ml_seed, ml_gold, None, "ml")
    check("adoption ml: -ഉം commas and full stops kept, quotes dropped",
          len(ml_sites) == 2 and ml_dropped["punctuation"] == 1, (ml_sites, ml_dropped))
    fr_sites, fr_dropped, _, _, _ = edit_sites(ml_seed, ml_gold, None, "fr")
    check("adoption fr: every punctuation-only edit dropped", len(fr_sites) == 0 and fr_dropped["punctuation"] == 3)
    # Normalisation: the gold differs from the editor's text by one full stop we added.
    editor = prose("# One\n\nthe blue car is today\n\n# Two\n\na very small dog runs\n")
    gold_n = prose("# One\n\nthe blue car is today.\n\n# Two\n\na very small dog runs\n")
    n_sites, n_dropped, _, _, _ = edit_sites(s_l, gold_n, editor)
    check("adoption: a site our normalisation introduced is dropped", n_dropped["normalisation"] == 1,
          (n_sites, n_dropped))

    # Keep-English arithmetic: paragraphs (8 ml / 10 letters) and (0 / 4); headings excluded.
    ke = prose("# Heading in English\n\n\u0d05\u0d05\u0d05\u0d05\u0d05\u0d05\u0d05\u0d05 ab\n\nabcd\n")
    check("keep-English: mean of 0.8 and 0.0 = 0.4", near(malayalam_share(ke), 0.4), malayalam_share(ke))
    check("keep-English: no letters is None", malayalam_share(prose("```\ncode\n```\n")) is None)

    # The stripper on an archived ml draft: whole-line excerpts of action-translation's
    # experiments/ml-benchmark/arms/2026-11-17-round7-python-essentials-v0.33.0/
    # python_essentials-v0.33.0-draw1.md (lines 1-14, 33-58, 60-62, 760-902, 950-1004), which has
    # gated exercise openers with options, a nested {hint}, a simple {exercise}, solutions with
    # code cells and a {math} block. A synthetic tail adds prose after the last region and a $$ block.
    text = read(FIXTURE) + "\n## Tail\n\nProse after the exercises.\n\n$$\n\\int_0^1 x\\,dx\n$$\n\nMore prose.\n"
    ml = prose_text(prose(text, verbatim=True))
    plain = prose_text(prose(text, verbatim=False))
    check("stripper: front matter and its heading map dropped", "headings:" not in plain and "jupytext" not in plain)
    check("stripper: target anchor and {raw} HTML dropped", "python_done_right" not in plain and "qe-notebook-header" not in plain)
    check("stripper: Malayalam prose kept", "\u0d38\u0d39\u0d3e\u0d2f\u0d3f\u0d15\u0d4d\u0d15\u0d41\u0d28\u0d4d\u0d28\u0d41" in ml)
    check("stripper: headings kept", "Python Essentials" in ml and "Exercises" in ml)
    check("stripper ml: no exercise-family prose survives",
          not any(s in ml for s in ("Part 1: Given", "Consider the polynomial", "Here's one possible solution",
                                    "Write a function that takes two sequences", "returns 0 if")), ml[-600:])
    check("stripper ml: prose after the last region kept", "Prose after the exercises." in ml)
    check("stripper: a gated opener's options never become prose",
          not re.search(r":(label|class):", plain), plain[:400])
    check("stripper: exercise prose kept without verbatim directives",
          "Part 1: Given two numeric lists" in plain and "Consider the polynomial" in plain)
    check("stripper: code, {math} and a '# == test == #' comment in a code cell dropped",
          "sum(x * y" not in plain and "a_0 + a_1" not in plain and "== test ==" not in plain)
    check("stripper: $$ display math dropped", "\\int_0^1" not in plain)
    check("stripper: the {index} directive body dropped", "single: Python" not in plain)
    check("stripper: '# == test == #' is not a section", len(sections(prose(text))) == 6, len(sections(prose(text))))

    # Fences and math the fixture does not have.
    doc = "\n".join([
        "Intro.", "", "~~~python", "tilde_code = 1", "~~~", "", "After tilde.", "",
        "```{code-cell} python3", "short_opener = 1", "````", "", "After a longer closer.", "",
        "The fee is $$5 here, odd.", "", "Still prose.", "",
        "$$ x^2 $$", "", "After one-line math.", "",
        "$$", "y^2", "$$ (eq-label)", "", "After labelled math.",
    ])
    p = prose_text(prose(doc, verbatim=False))
    check("stripper: a ~~~ fence dropped", "tilde_code" not in p and "After tilde." in p, p)
    check("stripper: a closer longer than its opener closes it", "short_opener" not in p and "After a longer closer." in p, p)
    check("stripper: a mid-line $$ in prose opens no math", "The fee is $$5 here, odd." in p and "Still prose." in p, p)
    check("stripper: one-line $$...$$ dropped alone", "x^2" not in p and "After one-line math." in p, p)
    check("stripper: a $$ block closed by a labelled $$ line", "y^2" not in p and "After labelled math." in p, p)

    failed = [c for c in checks if not c[1]]
    for name, ok, detail in checks:
        if not ok:
            sys.stderr.write("FAIL %s %s\n" % (name, detail))
    print("score.py self-test: %d of %d checks passed" % (len(checks) - len(failed), len(checks)))
    return 1 if failed else 0


def main(argv=None):
    ap = argparse.ArgumentParser(description="Score translation drafts of one golden (golden-score/1).")
    ap.add_argument("--job", help="job JSON file, or - for stdin")
    ap.add_argument("--self-test", action="store_true")
    args = ap.parse_args(argv)
    if args.self_test:
        return self_test()
    if not args.job:
        ap.error("--job or --self-test is required")
    job = json.load(sys.stdin) if args.job == "-" else json.loads(read(args.job))
    json.dump(score(job), sys.stdout, ensure_ascii=False)
    sys.stdout.write("\n")
    return 0


if __name__ == "__main__":
    sys.exit(main())
