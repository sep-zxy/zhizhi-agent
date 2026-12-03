import { afterEach, describe, expect, it, vi } from 'vitest'
import { cosineSimilarity, createEmbeddingProviderFromEnv, DisabledEmbeddingProvider, OpenAiCompatibleEmbeddingProvider } from '../src/index.ts'

const baseUrl = 'http://127.0.0.1:11434/v1///'
const vector = (index: number, value: number) => Array.from({ length: 1024 }, (_, slot) => slot === index ? value : 0)

afterEach(() => vi.unstubAllGlobals())

describe('OpenAI-compatible Wiki embeddings', () => {
  it('is disabled by default', async () => {
    const provider = createEmbeddingProviderFromEnv({})
    expect(provider).toBeInstanceOf(DisabledEmbeddingProvider)
    expect(provider.isEnabled).toBe(false)
    await expect(provider.embed(['no service'])).resolves.toEqual([])
  })

  it('sends complete text without an authorization header, sorts and normalizes the response', async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ data: [
      { index: 1, embedding: vector(1, 5) }, { index: 0, embedding: vector(0, 3) },
    ] }))
    vi.stubGlobal('fetch', fetchMock)
    const provider = createEmbeddingProviderFromEnv({ ZHIZHI_EMBEDDING_BASE_URL: baseUrl })
    const result = await provider.embed(['甲', '乙'])
    const [url, options] = fetchMock.mock.calls[0] ?? []
    expect(url).toBe('http://127.0.0.1:11434/v1/embeddings')
    expect(options?.method).toBe('POST')
    expect(new Headers(options?.headers).has('Authorization')).toBe(false)
    expect(options?.body).toBe(JSON.stringify({ model: 'qwen3-embedding:0.6b', input: ['甲', '乙'], dimensions: 1024 }))
    expect(result).toEqual([vector(0, 1), vector(1, 1)])
    expect(cosineSimilarity(result[0] ?? [], result[1] ?? [])).toBe(0)
  })

  it('rejects dimensions and indexes that do not match', async () => {
    const fetchMock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ data: [{ index: 0, embedding: [1] }] }))
      .mockResolvedValueOnce(Response.json({ data: [{ index: 1, embedding: vector(0, 1) }] }))
    vi.stubGlobal('fetch', fetchMock)
    const provider = new OpenAiCompatibleEmbeddingProvider({ baseUrl, modelId: 'test' })
    await expect(provider.embed(['甲'])).rejects.toMatchObject({ code: 'SCHEMA_INVALID' })
    await expect(provider.embed(['甲'])).rejects.toMatchObject({ code: 'SCHEMA_INVALID' })
  })

  it('wraps HTTP failure and timeout and attaches a configured key', async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValueOnce(new Response(null, { status: 500 }))
      .mockImplementationOnce((_url, options) => new Promise<Response>((_resolve, reject) => {
        const signal = options?.signal
        signal?.addEventListener('abort', () => reject(signal.reason), { once: true })
      }))
    vi.stubGlobal('fetch', fetchMock)
    const provider = new OpenAiCompatibleEmbeddingProvider({ baseUrl, modelId: 'test', apiKey: 'mock-key', timeoutMs: 5 })
    await expect(provider.embed(['甲'])).rejects.toMatchObject({ code: 'LLM_PROVIDER_ERROR', retryable: true })
    expect(new Headers(fetchMock.mock.calls[0]?.[1]?.headers).get('Authorization')).toBe('Bearer mock-key')
    await expect(provider.embed(['甲'])).rejects.toMatchObject({ code: 'LLM_PROVIDER_ERROR', retryable: true })
  })
})
