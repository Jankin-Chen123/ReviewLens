import { z } from 'zod';
export const createExportSchema = z.strictObject({
  idempotency_key: z.string().min(1).max(200),
  include_csv: z.boolean().default(true),
});
export const exportFileSchema = z.object({
  artifact_id: z.string(),
  filename: z.string().regex(/^[a-z][a-z0-9-]*\.(json|jsonl|csv|md|zip)$/),
  mime_type: z.string(),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  byte_size: z.number().int().nonnegative(),
});
export const exportSummarySchema = z.object({
  export_id: z.string(),
  run_id: z.string(),
  created_at: z.string(),
  privacy: z.literal('pseudonymized_with_contact_redaction'),
  missing_stages: z.array(z.string()),
  files: z.array(exportFileSchema),
  bundle: exportFileSchema,
});
export const exportResponseSchema = z.object({
  export: exportSummarySchema,
  reused: z.boolean(),
});
export const exportListSchema = z.object({
  items: z.array(exportSummarySchema),
});
export type ExportFile = z.infer<typeof exportFileSchema>;
export type ExportSummary = z.infer<typeof exportSummarySchema>;
