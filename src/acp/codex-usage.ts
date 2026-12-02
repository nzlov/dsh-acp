import { z } from 'zod'

// codex-acp documents a single model entry for the prompt's usage in quota metadata.
const quotaMetadata = z.object({
  quota: z.object({ model_usage: z.tuple([z.object({ model: z.string().trim().min(1).max(256) })]) }),
})

export function codexResponseModel(metadata: unknown): string | undefined {
  return quotaMetadata.safeParse(metadata).data?.quota.model_usage[0].model
}
