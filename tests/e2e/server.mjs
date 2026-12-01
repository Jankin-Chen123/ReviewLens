// A separate process, private database and Pi faux provider. Never loaded by npm start.
import {
  fauxProvider,
  fauxAssistantMessage,
  fauxToolCall,
  InMemoryCredentialStore,
  InMemoryModelsStore,
} from '@earendil-works/pi-ai';
import { ModelRuntime } from '@earendil-works/pi-coding-agent';
import { createServer } from '../../apps/api/dist/server.js';

if (!process.send || !process.env.REVIEWLENS_DATA_DIR)
  throw new Error('Use npm run test:e2e to start the isolated fixture');
if (Object.keys(process.env).some((key) => /^(LLM_|EMBEDDING_)/.test(key)))
  throw new Error('Model configuration must not enter the E2E process');

const faux = fauxProvider({
  provider: 'reviewlens-offline-e2e',
  tokensPerSecond: 1000000,
});
const runtime = await ModelRuntime.create({
  credentials: new InMemoryCredentialStore(),
  modelsStore: new InMemoryModelsStore(),
  modelsPath: null,
  refreshOnCreate: false,
  allowModelNetwork: false,
});
runtime.registerNativeProvider(faux.provider);
const steps = new Map();
const calls = {
  classify: 0,
  extract: 0,
  narrative: 0,
  embedding: 0,
  coordinate: 0,
};
const response = (context) => {
  if (JSON.stringify(context.messages).includes('GOLD_ONLY_E2E'))
    throw new Error('Reference answer leaked to model input');
  const content = context.messages
    .filter((message) => message.role === 'user')
    .at(-1)?.content;
  const inputText =
    typeof content === 'string'
      ? content
      : content
          ?.filter((part) => part.type === 'text')
          .map((part) => part.text)
          .join('\n');
  // ModelRuntime normalizes systemPrompt into a leading system message.
  const system = JSON.stringify(
    context.messages.filter((message) => message.role === 'system'),
  );
  if (typeof inputText !== 'string')
    throw new Error('E2E input must be a string');
  if (inputText.startsWith('{')) {
    const input = JSON.parse(inputText);
    if (system.includes('# narrative-v1')) {
      calls.narrative++;
      const first = input.evidence[0];
      if (!first) throw new Error('E2E missing narrative evidence');
      return fauxAssistantMessage(
        JSON.stringify({
          focus_aspects: [first.normalized_aspect],
          statements: [
            {
              kind: 'concern',
              fragments: [
                { quadruple_id: first.quadruple_id, quote: first.text },
              ],
            },
          ],
        }),
      );
    }
    const review = input.focus;
    if (!review) throw new Error('E2E unexpected correction or model input');
    const request = review.review_id === 'e2e-request';
    if (system.includes('# classify-v3')) {
      calls.classify++;
      return fauxAssistantMessage(
        JSON.stringify({
          is_effective: true,
          labels: [request ? 'request' : 'experience'],
          reason: 'SIMULATED E2E response, not model performance evidence',
        }),
      );
    }
    if (!system.includes('# extract-v3'))
      throw new Error('E2E unexpected business prompt');
    calls.extract++;
    const negative = review.review_id === 'e2e-reply';
    return fauxAssistantMessage(
      JSON.stringify({
        quadruples: [
          {
            aspect: request ? '应用分身' : '拍照',
            target: '小米15',
            opinion: request ? review.text : negative ? '模糊' : '清晰',
            sentiment: request ? 'neutral' : negative ? 'negative' : 'positive',
            normalized_aspect: request ? '系统功能' : '拍照',
            normalized_target: '小米15',
            aspect_resolution: 'explicit',
            target_granularity: 'model',
            evidence: ['aspect', 'target', 'opinion', 'sentiment'].map(
              (field) => ({
                field,
                source: 'review_text',
                review_id: review.review_id,
                quote: review.text,
              }),
            ),
          },
        ],
        reason: 'SIMULATED E2E structured extraction',
      }),
    );
  }
  const match = inputText.match(/run_id=("[^"\r\n]+")/);
  if (!match) throw new Error('E2E coordinator run ID missing');
  const runId = JSON.parse(match[1]);
  const index = steps.get(runId) ?? 0;
  steps.set(runId, index + 1);
  calls.coordinate++;
  const names = [
    'inspect_dataset',
    'preprocess_reviews',
    'extract_atos',
    'validate_atos',
  ];
  if (inputText.includes('# orchestrate-analysis-v1'))
    names.push(
      'embed_quadruples',
      'cluster_topics',
      'project_embeddings',
      'generate_narratives',
      'validate_narratives',
    );
  const name = names[index];
  return name
    ? fauxAssistantMessage(fauxToolCall(name, { run_id: runId }), {
        stopReason: 'toolUse',
      })
    : fauxAssistantMessage('SIMULATED E2E coordinator finished');
};
faux.setResponses(Array.from({ length: 200 }, () => response));
const app = await createServer({
  runManagerOptions: {
    simulated: true,
    clientFactory: async () => ({ runtime, model: faux.getModel() }),
    embeddingRequest: async (texts) => {
      calls.embedding++;
      return {
        vectors: texts.map((text) =>
          text.includes('neutral')
            ? [0, 0, 1]
            : text.includes('negative')
              ? [0, 1, 0]
              : [1, 0, 0],
        ),
        dimension: 3,
        reportedModel: 'simulated-embedding',
        reportedVersion: 'e2e-v1',
      };
    },
  },
});
await app.listen({ host: '127.0.0.1', port: 0 });
const address = app.server.address();
process.send({ ready: true, baseUrl: `http://127.0.0.1:${address.port}` });
process.on('message', async (message) => {
  if (message === 'stats') process.send({ stats: calls });
  if (message === 'close') {
    await app.close();
    process.exit(0);
  }
});
process.on('disconnect', () => {
  void app.close().finally(() => process.exit(1));
});
