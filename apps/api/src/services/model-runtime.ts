import {
  InMemoryCredentialStore,
  InMemoryModelsStore,
} from '@earendil-works/pi-ai';
import { ModelRuntime } from '@earendil-works/pi-coding-agent';
import { getCapabilities } from '../config/environment.js';

export async function createTextModelRuntime() {
  if (getCapabilities().llm.status !== 'unverified')
    throw new Error('LLM_CONFIGURATION_INVALID');
  const runtime = await ModelRuntime.create({
    credentials: new InMemoryCredentialStore(),
    modelsStore: new InMemoryModelsStore(),
    modelsPath: null,
    allowModelNetwork: false,
    refreshOnCreate: false,
  });
  const providerId = 'reviewlens-text';
  const deepseekThinking = process.env.LLM_THINKING_FORMAT === 'deepseek';
  await runtime.setRuntimeApiKey(providerId, process.env.LLM_API_KEY!);
  runtime.registerProvider(providerId, {
    api: 'openai-completions',
    baseUrl: process.env.LLM_BASE_URL!,
    models: [
      {
        id: process.env.LLM_MODEL!,
        name: process.env.LLM_MODEL!,
        api: 'openai-completions',
        // With thinking off, Pi still needs to know the model supports the
        // DeepSeek switch so it sends thinking.type=disabled explicitly.
        reasoning: deepseekThinking,
        input: ['text'],
        contextWindow: Number(process.env.LLM_CONTEXT_WINDOW),
        maxTokens: Number(process.env.LLM_MAX_OUTPUT_TOKENS),
        // SDK requires numeric rates; public capability reports keep unknown pricing null.
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        compat: {
          supportsDeveloperRole: false,
          supportsStore: false,
          supportsReasoningEffort: false,
          maxTokensField: 'max_tokens',
          ...(deepseekThinking ? { thinkingFormat: 'deepseek' as const } : {}),
        },
      },
    ],
  });
  const model = runtime.getModel(providerId, process.env.LLM_MODEL!);
  if (!model) throw new Error('LLM_MODEL_UNAVAILABLE');
  return { runtime, model };
}
