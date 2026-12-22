// Stub of action-translation's dist/models.js for model-eval's offline tests.
export const DEFAULT_CLAUDE_MODEL = 'claude-sonnet-5';
const OFF = { label: 'thinking-disabled', thinking: { type: 'disabled' }, alwaysThinks: false };
const ADAPTIVE = { label: 'adaptive/medium', thinking: { type: 'adaptive' }, alwaysThinks: true };
export function requestPolicyFor(model) {
  return model.startsWith('claude-opus-5') ? ADAPTIVE : OFF;
}
export function maxTokensFor(model, operation) {
  if (operation !== 'fullDocument') throw new Error(`stub: unknown operation ${operation}`);
  return requestPolicyFor(model).alwaysThinks ? 128000 : 64000;
}
