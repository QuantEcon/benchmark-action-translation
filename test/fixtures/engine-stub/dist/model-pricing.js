// Stub of action-translation's dist/model-pricing.js for model-eval's offline tests. These are
// DESIGN.md's list prices (Sonnet $2/$10, Opus $4/$20, cache reads $0.20), not the engine's.
const SONNET = { in: 2, out: 10, cacheRead: 0.2, cacheWrite5m: 2.5, cachePricesEstimated: false };
const OPUS = { in: 4, out: 20, cacheRead: 0.2, cacheWrite5m: 5, cachePricesEstimated: false };
export const MODEL_PRICING = {
  'claude-sonnet-5': SONNET,
  'claude-sonnet-5-5': SONNET,
  'claude-opus-5-5': OPUS,
};
export function priceFor(model) {
  return Object.hasOwn(MODEL_PRICING, model) ? MODEL_PRICING[model] : undefined;
}
