// A fake Anthropic Messages API, preloaded into every Node process of an end-to-end run with
//
//   NODE_OPTIONS="--import <this file>"
//
// It replaces globalThis.fetch before any program code runs, so the engine's CLI (which builds
// its SDK client with the global fetch) talks to this file and never to the network. It answers:
//
// - POST <ANTHROPIC_BASE_URL>/v1/messages, streamed, which must be a `.invalid` host: a
//   deterministic pseudo-translation of the English in the request, built so that the engine's
//   structural-parity guard accepts it (fences, directives, anchors, math and code untouched);
// - GET of any URL listed in the JSON file FAKE_ROUTES (url -> {file} or {json}), for the goldens
//   and the sweep's GitHub listing in model-eval's own process.
//
// Anything else throws. Nothing is ever forwarded.
//
// FAKE_API_PLAN (JSON) scripts misbehaviour per draw: {refuse: [rule], parityBreak: [rule],
// slow: [rule + ms]}, where a rule is {model, target} and target is a suffix of the draw's
// `init -t` directory, such as "ml/functions/1". A slow draw answers after `ms` milliseconds, so
// a test can stop a run while that draw is in flight. The SSE wire shape is copied from action-translation's
// src/test-support/fake-anthropic-api.ts (SDK 0.131): message_start, content blocks as two
// deltas, message_delta with the stop reason and final usage, message_stop; bytes in 7-byte chunks.
import { readFileSync } from 'node:fs';
import { pseudoTranslate } from './pseudo-translate.mjs';

const BASE = process.env.ANTHROPIC_BASE_URL ?? '';
const PLAN = process.env.FAKE_API_PLAN ? JSON.parse(process.env.FAKE_API_PLAN) : {};
const ROUTES = process.env.FAKE_ROUTES ? JSON.parse(readFileSync(process.env.FAKE_ROUTES, 'utf8')) : {};
const CHUNK = 7;
let serial = 0;

globalThis.fetch = async function fakeFetch(input, init = {}) {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
  const method = String(init.method ?? (typeof input === 'object' && input.method ? input.method : 'GET')).toUpperCase();
  if (method === 'GET' && Object.hasOwn(ROUTES, url)) {
    const route = ROUTES[url];
    if (route.file) return new Response(readFileSync(route.file), { status: 200 });
    return new Response(JSON.stringify(route.json), { status: 200, headers: { 'content-type': 'application/json' } });
  }
  if (method === 'POST' && BASE && new URL(BASE).hostname.endsWith('.invalid') && url === `${BASE.replace(/\/$/, '')}/v1/messages`) {
    return messages(JSON.parse(String(init.body)));
  }
  throw new TypeError(`fake-messages-api: refusing to fetch ${method} ${url} (not a fake route; nothing is forwarded)`);
};

async function messages(body) {
  serial++;
  if (body.stream !== true) return invalid('only streamed requests are faked');
  const blocks = body.messages?.[0]?.content;
  if (!Array.isArray(blocks) || blocks.length !== 2) return invalid('expected one user message of two text blocks');
  const [stable, volatile] = blocks.map((b) => String(b.text ?? ''));
  const lang = /lecture from \S+ to (\S+)\./.exec(stable)?.[1];
  const doc = /\nCONTENT:\n([\s\S]*)\n\nProvide the complete translated document maintaining exact MyST structure\.$/.exec(volatile)?.[1];
  if (!lang || doc === undefined) return invalid('not a full-document translation request');
  const target = targetDir();
  const model = String(body.model);
  const draw = Number(/\/(\d+)$/.exec(target)?.[1] ?? 0);
  const slow = (PLAN.slow ?? []).find((r) => matches([r], model, target));
  if (slow) await new Promise((resolve) => setTimeout(resolve, slow.ms));
  const thinks = body.thinking?.type === 'adaptive';
  const content = thinks ? [{ type: 'thinking', thinking: '', signature: `sig-${serial}` }] : [];
  let stop = 'end_turn';
  let stopDetails = null;
  let text;
  if (matches(PLAN.refuse, model, target)) {
    stop = 'refusal';
    stopDetails = { type: 'refusal', category: null, explanation: null };
    text = pseudoTranslate(doc, lang, model, draw).slice(0, 200);
  } else {
    text = pseudoTranslate(doc, lang, model, draw);
    if (matches(PLAN.parityBreak, model, target)) text = dropLastAnchor(text);
  }
  content.push({ type: 'text', text });
  const thinking = thinks ? 400 : 0;
  const usage = {
    input_tokens: Math.ceil(volatile.length / 4),
    output_tokens: Math.ceil(text.length / 3) + thinking,
    cache_read_input_tokens: Math.ceil(stable.length / 4),
    cache_creation_input_tokens: 0,
    thinking,
  };
  return sse(model, content, stop, stopDetails, usage);
}

/** Remove the document's last `(label)=` line: a parity break the engine cannot repair (the
 * pre-title anchors are restored from the source, so the first one would not do). */
function dropLastAnchor(text) {
  const lines = text.split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    if (/^\([\w:.-]+\)=\s*$/.test(lines[i])) {
      lines.splice(i, 1);
      break;
    }
  }
  return lines.join('\n');
}

/** The draw's `init -t` directory, from this process's own arguments. */
function targetDir() {
  const i = process.argv.indexOf('-t');
  return i > 0 ? process.argv[i + 1] : '';
}

function matches(rules, model, target) {
  return (rules ?? []).some((r) => r.model === model && target.endsWith(`/${r.target}`));
}

// ─── the wire ────────────────────────────────────────────────────────────────

function usageBlock(u, outputSoFar) {
  return {
    input_tokens: u.input_tokens,
    output_tokens: outputSoFar ?? u.output_tokens,
    cache_creation_input_tokens: u.cache_creation_input_tokens,
    cache_read_input_tokens: u.cache_read_input_tokens,
    cache_creation: null,
    inference_geo: null,
    output_tokens_details: u.thinking ? { thinking_tokens: u.thinking } : null,
    server_tool_use: null,
    service_tier: 'standard',
  };
}

function sse(model, content, stopReason, stopDetails, usage) {
  const events = [
    {
      type: 'message_start',
      message: {
        id: `msg_fake_${serial}`, type: 'message', role: 'assistant', model, content: [],
        container: null, diagnostics: null, stop_reason: null, stop_sequence: null, stop_details: null,
        usage: usageBlock(usage, 1),
      },
    },
  ];
  content.forEach((block, index) => {
    if (block.type === 'text') {
      events.push({ type: 'content_block_start', index, content_block: { type: 'text', text: '', citations: null } });
      const chars = Array.from(block.text);
      const half = Math.ceil(chars.length / 2);
      for (const piece of [chars.slice(0, half).join(''), chars.slice(half).join('')]) {
        if (piece) events.push({ type: 'content_block_delta', index, delta: { type: 'text_delta', text: piece } });
      }
    } else {
      events.push({ type: 'content_block_start', index, content_block: { type: 'thinking', thinking: '', signature: '' } });
      events.push({ type: 'content_block_delta', index, delta: { type: 'signature_delta', signature: block.signature } });
    }
    events.push({ type: 'content_block_stop', index });
  });
  events.push(
    {
      type: 'message_delta',
      delta: { stop_reason: stopReason, stop_sequence: null, stop_details: stopDetails, container: null },
      usage: {
        output_tokens: usage.output_tokens, input_tokens: null, cache_creation_input_tokens: null,
        cache_read_input_tokens: null, output_tokens_details: usageBlock(usage).output_tokens_details, server_tool_use: null,
      },
    },
    { type: 'message_stop' },
  );
  const bytes = new TextEncoder().encode(events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(''));
  let offset = 0;
  const stream = new ReadableStream({
    pull(controller) {
      if (offset >= bytes.length) return controller.close();
      controller.enqueue(bytes.slice(offset, offset + CHUNK));
      offset += CHUNK;
    },
  });
  return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream; charset=utf-8', 'request-id': `req_fake_${serial}` } });
}

function invalid(message) {
  return new Response(JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: `fake-messages-api: ${message}` } }), {
    status: 400,
    headers: { 'content-type': 'application/json', 'request-id': `req_fake_${serial}` },
  });
}
