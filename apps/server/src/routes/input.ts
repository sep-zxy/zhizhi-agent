import type { HonoRequest } from 'hono'
import { ZhizhiError } from '@zhizhi/errors'
import type { ZodType } from 'zod'

export function parseInput<T>(schema: ZodType<T>, data: unknown, message: string): T {
  const parsed = schema.safeParse(data)
  if (!parsed.success) throw new ZhizhiError({ code: 'VALIDATION_FAILED', message, cause: parsed.error })
  return parsed.data
}

export async function parseJson<T>(schema: ZodType<T>, request: HonoRequest, message: string): Promise<T> {
  const data: unknown = await request.json().catch((cause: unknown) => {
    throw new ZhizhiError({ code: 'VALIDATION_FAILED', message, cause })
  })
  return parseInput(schema, data, message)
}
