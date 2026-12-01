import { checkModelCapabilities } from '../apps/api/src/services/capability-check.js';

console.log(
  'Real capability check: invokes configured LLM and Embedding services. No review data.',
);
const services: ('llm' | 'embedding')[] = process.argv.includes(
  '--embedding-only',
)
  ? ['embedding']
  : process.argv.includes('--llm-only')
    ? ['llm']
    : ['llm', 'embedding'];
const report = await checkModelCapabilities(services);
console.log(JSON.stringify(report, null, 2));
if (services.some((key) => report[key].status !== 'available'))
  process.exitCode = 1;
