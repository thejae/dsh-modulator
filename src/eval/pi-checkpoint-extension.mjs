// Explicitly loaded by the checkpoint runner with tool and extension discovery
// disabled. No prompt goes through Pi's agent loop, even if this fails to load.
import { readFileSync, writeFileSync } from 'node:fs';

function fitsBudget(model, { pricing, maxSpendUsd, maxTokens }) {
  if (maxSpendUsd == null) return true;
  if (!Number.isSafeInteger(model.contextWindow) || model.contextWindow < 1) return false;

  // Pi knows the model's full input window and any long-context price tiers.
  const rates = pricing
    ? [{ input: pricing.inputPer1M, output: pricing.outputPer1M,
        cacheRead: pricing.cachedPer1M, cacheWrite: pricing.inputPer1M }]
    : [model.cost, ...(model.cost?.tiers ?? [])];
  if (!pricing && !rates.some(rate => rate?.input > 0 || rate?.output > 0)) return false;
  return rates.every(rate => {
    if (!rate) return false;
    const { input, output, cacheRead, cacheWrite } = rate;
    if (![input, output, cacheRead, cacheWrite].every(n => Number.isFinite(n) && n >= 0)) return false;
    const maxInputCost = model.contextWindow * Math.max(input, cacheRead, cacheWrite);
    return (maxInputCost + maxTokens * output) / 1e6 <= maxSpendUsd;
  });
}

export default function checkpointExtension(pi) {
  let started = false;
  pi.on('session_start', async (_event, ctx) => {
    if (started) return;
    started = true;
    const job = JSON.parse(readFileSync('request.json', 'utf8'));
    const save = result => writeFileSync('response.json', JSON.stringify(result), { flag: 'wx', mode: 0o600 });
    if (!ctx.model || typeof ctx.modelRegistry?.complete !== 'function') {
      return save({ error: 'Pi requires a selected model and modelRegistry.complete support' });
    }
    if (!fitsBudget(ctx.model, job)) {
      return save({ error: 'Pi model pricing is unavailable or its maximum cost exceeds the spend allowance',
        spend_cap_reached: true });
    }
    // Descriptions and JSON schemas only. There are no executable tool handlers.
    const message = await ctx.modelRegistry.complete(ctx.model, {
      messages: [{ role: 'user', content: job.prompt, timestamp: Date.now() }],
      tools: job.tools,
    }, { maxTokens: job.maxTokens, maxRetries: 0, temperature: job.temperature });
    save({ message });
  });
}
