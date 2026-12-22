// The fake Messages API's pseudo-translation: a deterministic stand-in for a translation that
// keeps everything the engine's structural-parity guard checks (front matter, fences and what
// they hold, `$$` math, target anchors, cell breaks, comments) and rewrites prose words into the
// target language's script. A share of words, set by the model's name and varied per draw by a
// hash, stays English, so drafts differ between models and between draws. ml keeps headings in
// English, as the ml edition does.

function fnv(text) {
  let h = 0x811c9dc5;
  for (const ch of text) h = Math.imul(h ^ ch.codePointAt(0), 0x01000193) >>> 0;
  return h;
}

const SCRIPT = {
  ml: (w) => [...w.toLowerCase()].map((c) => String.fromCodePoint(0x0d15 + ((c.codePointAt(0) - 97 + 30) % 30))).join(''),
  fa: (w) => [...w.toLowerCase()].map((c) => String.fromCodePoint(0x0627 + ((c.codePointAt(0) - 97 + 26) % 26))).join(''),
  'zh-cn': (w) => String.fromCodePoint(0x4e00 + (fnv(w.toLowerCase()) % 3000)),
  fr: (w) => w.replace(/[aeiou]/g, (v) => ({ a: 'e', e: 'é', i: 'i', o: 'ou', u: 'u' })[v]),
};

/** Keep `share`% of words English; the rest go through the language's mapping. */
function word(w, lang, model, draw, share) {
  if (fnv(`${w}|${model}|${draw}`) % 100 < share) return w;
  return (SCRIPT[lang] ?? SCRIPT.fr)(w);
}

const PROTECTED = /(`[^`]*`|\$[^$]*\$|\[[^\]]*\]\([^)]*\)|<[^>]+>|https?:\/\/\S+)/;

export function pseudoTranslate(doc, lang, model, draw) {
  const share = 15 + (fnv(model) % 20);
  const lines = doc.split('\n');
  const out = [];
  let front = false;
  let math = false;
  const fences = [];
  lines.forEach((line, i) => {
    if (i === 0 && line.trim() === '---') front = true;
    else if (front) {
      if (line.trim() === '---') front = false;
    } else {
      const fence = /^\s*(`{3,}|~{3,}|:{3,})(.*)$/.exec(line);
      if (fence) {
        const top = fences[fences.length - 1];
        if (top && fence[1][0] === top[0] && fence[1].length >= top.length && !fence[2].trim()) fences.pop();
        else fences.push(fence[1]);
      } else if (!fences.length) {
        const delims = (line.match(/\$\$/g) ?? []).length;
        if (math || delims) {
          if (delims % 2) math = !math;
        } else if (!/^\s*(\([\w:.-]+\)=|\+\+\+|%)/.test(line)) {
          const heading = /^(#{1,6}\s+)(.*)$/.exec(line);
          if (heading && lang === 'ml') {
            out.push(line);
            return;
          }
          const [prefix, rest] = heading ? [heading[1], heading[2]] : ['', line];
          const translated = rest
            .split(PROTECTED)
            .map((part, k) => (k % 2 ? part : part.replace(/[A-Za-z]+/g, (w) => word(w, lang, model, draw, share))))
            .join('');
          out.push(prefix + translated);
          return;
        }
      }
    }
    out.push(line);
  });
  return out.join('\n');
}

