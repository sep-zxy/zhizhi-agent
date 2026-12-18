import type { ZodType } from 'zod'
import { ZhizhiError } from '@zhizhi/errors'

export function parseWikiInput<Output>(schema: ZodType<Output>, input: unknown, message: string): Output {
  const parsed = schema.safeParse(input)
  if (!parsed.success) throw new ZhizhiError({ code: 'VALIDATION_FAILED', message, cause: parsed.error })
  return parsed.data
}
