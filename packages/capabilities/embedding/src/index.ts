import { z } from 'zod'
import { ZhizhiError } from '@zhizhi/errors'

export const EMBEDDING_DIMENSIONS = 1024 as const
const DEFAULT_TIMEOUT_MS = 15_000

export interface EmbeddingProvider {
  readonly providerId: string
  readonly modelId: string
  readonly dimensions: typeof EMBEDDING_DIMENSIONS
  readonly isEnabled: boolean
  embed(texts: readonly string[], signal?: AbortSignal): Promise<number[][]>
}

const ResponseSchema = z.object({
  data: z.array(z.object({ index: z.number().int().nonnegative(), embedding: z.array(z.number()).length(EMBEDDING_DIMENSIONS) })),
})

const EnvSchema = z.object({
  ZHIZHI_EMBEDDING_BASE_URL: z.url({ protocol: /^https?$/u }),
  ZHIZHI_EMBEDDING_MODEL: z.string().trim().min(1).default('qwen3-embedding:0.6b'),
  ZHIZHI_EMBEDDING_API_KEY: z.string().trim().optional(),
})

interface OpenAiCompatibleEmbeddingOptions {
  readonly baseUrl: string
  readonly modelId: string
  readonly apiKey?: string | undefined
  readonly timeoutMs?: number
}

export class OpenAiCompatibleEmbeddingProvider implements EmbeddingProvider {
  readonly providerId = 'openai-compatible'
  readonly dimensions = EMBEDDING_DIMENSIONS
  readonly isEnabled = true
  readonly modelId: string
  private readonly endpoint: string
  private readonly timeoutMs: number

  constructor(private readonly options: OpenAiCompatibleEmbeddingOptions) {
    this.modelId = options.modelId
    this.endpoint = `${options.baseUrl.replace(/\/+$/u, '')}/embeddings`
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
  }

  async embed(texts: readonly string[], signal?: AbortSignal): Promise<number[][]> {
    if (texts.length === 0) return []
    const timeout = AbortSignal.timeout(this.timeoutMs)
    const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout
    const headers = new Headers({ 'Content-Type': 'application/json' })
    if (this.options.apiKey?.trim()) headers.set('Authorization', `Bearer ${this.options.apiKey.trim()}`)

    let payload: unknown
    try {
      const response = await fetch(this.endpoint, {
        method: 'POST', headers, signal: requestSignal,
        body: JSON.stringify({ model: this.modelId, input: texts, dimensions: this.dimensions }),
      })
      if (!response.ok) throw new Error(`Embedding HTTP ${response.status}`)
      payload = await response.json()
    } catch (cause) {
      throw new ZhizhiError({ code: 'LLM_PROVIDER_ERROR', message: 'Embedding request failed', retryable: true, cause })
    }
    const parsed = ResponseSchema.safeParse(payload)
    if (!parsed.success) {
      throw new ZhizhiError({ code: 'SCHEMA_INVALID', message: 'Embedding response must contain 1024-dimensional vectors', cause: parsed.error })
    }
    const ordered = parsed.data.data.sort((a, b) => a.index - b.index)
    if (ordered.length !== texts.length || ordered.some((entry, index) => entry.index !== index)) {
      throw new ZhizhiError({ code: 'SCHEMA_INVALID', message: 'Embedding response indexes do not match the input' })
    }
    const vectors = ordered.map(({ embedding }) => l2Normalize(embedding))
    if (vectors.some(vector => vector.every(value => value === 0))) {
      throw new ZhizhiError({ code: 'SCHEMA_INVALID', message: 'Embedding response contains a zero vector' })
    }
    return vectors
  }
}

export class DisabledEmbeddingProvider implements EmbeddingProvider {
  readonly providerId = 'disabled'
  readonly modelId = 'none'
  readonly dimensions = EMBEDDING_DIMENSIONS
  readonly isEnabled = false

  async embed(_texts: readonly string[], _signal?: AbortSignal): Promise<number[][]> {
    return []
  }
}

export function createEmbeddingProviderFromEnv(env: NodeJS.ProcessEnv): EmbeddingProvider {
  const baseUrl = env['ZHIZHI_EMBEDDING_BASE_URL']?.trim()
  if (!baseUrl) return new DisabledEmbeddingProvider()
  const config = EnvSchema.safeParse({ ...env, ZHIZHI_EMBEDDING_BASE_URL: baseUrl })
  if (!config.success) {
    throw new ZhizhiError({ code: 'VALIDATION_FAILED', message: 'Invalid embedding configuration', cause: config.error })
  }
  return new OpenAiCompatibleEmbeddingProvider({
    baseUrl: config.data.ZHIZHI_EMBEDDING_BASE_URL,
    modelId: config.data.ZHIZHI_EMBEDDING_MODEL,
    apiKey: config.data.ZHIZHI_EMBEDDING_API_KEY,
  })
}

export function l2Normalize(vec: readonly number[]): number[] {
  const scale = Math.max(...vec.map(Math.abs))
  if (!Number.isFinite(scale) || scale === 0) return vec.map(() => 0)
  const scaled = vec.map(value => value / scale)
  const norm = Math.hypot(...scaled)
  return scaled.map(value => value / norm)
}

export function cosineSimilarity(a: readonly number[], b: readonly number[]): number {
  if (a.length !== b.length) return 0
  const left = l2Normalize(a)
  const right = l2Normalize(b)
  const similarity = left.reduce((sum, value, index) => sum + value * (right[index] ?? 0), 0)
  return Math.max(-1, Math.min(1, similarity))
}
