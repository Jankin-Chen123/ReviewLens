import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { targetGranularitySchema } from '@reviewlens/contracts';
import { projectRoot } from '../config/environment.js';
export const validationVersion = 'opinion-grounding-v8';

const taxonomySchema = z.strictObject({
  version: z.string(),
  aspects: z.array(z.string()),
  target_aliases: z.array(
    z.strictObject({
      canonical: z.string(),
      granularity: targetGranularitySchema,
      aliases: z.array(z.string()),
    }),
  ),
});
export function loadAnalysisResources() {
  const prompts = Object.fromEntries(
    ['classify-v3', 'extract-v3', 'repair-v3', 'product-title-v1'].map(
      (version) => [
        version,
        readFileSync(join(projectRoot, 'prompts', `${version}.md`), 'utf8'),
      ],
    ),
  );
  const taxonomyText = readFileSync(
    join(projectRoot, 'prompts/taxonomy-v2.json'),
    'utf8',
  );
  const taxonomy = taxonomySchema.parse(JSON.parse(taxonomyText));
  const hash = createHash('sha256')
    .update(JSON.stringify({ prompts, taxonomyText, validationVersion }))
    .digest('hex');
  return { prompts, taxonomy, hash };
}
export type AnalysisResources = ReturnType<typeof loadAnalysisResources>;
