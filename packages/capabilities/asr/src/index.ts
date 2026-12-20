import { execFile } from 'node:child_process'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import { z } from 'zod'
import { ZhizhiError } from '@zhizhi/errors'
import { splitAudio, CHUNK_SECONDS } from './split.ts'

const execFileAsync = promisify(execFile)
const MEDIA_REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308])
const MAX_MEDIA_REDIRECTS = 3

export async function fetchRemoteMedia(url: string, fetchImpl: typeof fetch, options: RequestInit = {}): Promise<Response> {
  const origin = URL.parse(url)
  if (!origin || !['http:', 'https:'].includes(origin.protocol) || origin.username || origin.password) {
    throw new ZhizhiError({ code: 'VALIDATION_FAILED', message: 'Invalid remote media URL' })
  }

  let target = url
  for (let hops = 0; ; hops += 1) {
    const response = await fetchImpl(target, { ...options, redirect: 'manual' })
    if (!MEDIA_REDIRECT_STATUSES.has(response.status)) return response
    await response.body?.cancel()
    const location = response.headers.get('location')
    const next = location === null ? null : URL.parse(location, target)
    if (!next || next.origin !== origin.origin || next.protocol !== origin.protocol || next.username || next.password) {
      throw new ZhizhiError({ code: 'PLUGIN_UNAVAILABLE', message: 'Remote media redirected outside its origin' })
    }
    if (hops >= MAX_MEDIA_REDIRECTS) {
      throw new ZhizhiError({ code: 'PLUGIN_UNAVAILABLE', message: 'Remote media exceeded the redirect limit' })
    }
    target = next.href
  }
}

export interface TranscriptSegment {
  readonly startSec: number
  readonly endSec: number
  readonly text: string
  readonly speaker?: string
}

export interface AsrMediaSource {
  readonly kind: 'video' | 'audio'
  readonly localPath?: string
  readonly remoteUrl?: string
  readonly downloadHeaders?: Record<string, string>
  readonly durationSec?: number
}

export interface AsrTranscribeRequest {
  readonly media: AsrMediaSource
  readonly languageHint?: string
  readonly context?: {
    readonly title: string
    readonly topics: readonly string[]
    readonly rawBody: string
  }
  readonly signal?: AbortSignal
}

export interface AsrTranscribeResult {
  readonly providerId: string
  readonly fullText: string
  readonly segments: TranscriptSegment[]
}

/**
 * 公共基础能力缝隙：语音转写（ASR）。
 * 抖音、B 站、YouTube、播客与本地视频来源共享此接口，严禁在单平台插件内重复实现 ASR 逻辑。
 */
export interface AsrProvider {
  readonly providerId: string
  readonly supportsTimestamps: boolean
  healthcheck(): Promise<{ ok: boolean; detail?: string }>
  transcribe(request: AsrTranscribeRequest): Promise<AsrTranscribeResult>
}

export interface OpenAiCompatibleAsrConfig extends WhisperConfig {
  readonly providerId?: string
  readonly baseUrl: string
  readonly model: string
}

const WhisperVerboseResponseSchema = z.object({
  text: z.string().default(''),
  segments: z
    .array(
      z.object({
        start: z.number().nonnegative(),
        end: z.number().nonnegative(),
        text: z.string(),
      }),
    )
    .optional(),
})

interface WhisperConfig {
  readonly apiKey: string
  readonly ffmpegPath?: string
  readonly fetchImpl?: typeof fetch
  readonly timeoutMs?: number
}

type AudioRequest = Pick<RequestInit, 'body' | 'headers'>

abstract class WhisperProvider implements AsrProvider {
  abstract readonly providerId: string
  protected abstract readonly model: string
  readonly supportsTimestamps = true
  protected abstract readonly endpointUrl: string
  protected abstract readonly resultSchema: z.ZodType<z.infer<typeof WhisperVerboseResponseSchema>>
  protected readonly apiKey: string
  protected readonly ffmpegPath: string
  protected readonly fetchImpl: typeof fetch
  private readonly timeoutMs: number

  constructor(config: WhisperConfig) {
    this.apiKey = config.apiKey.trim()
    this.ffmpegPath = config.ffmpegPath ?? 'ffmpeg'
    this.fetchImpl = config.fetchImpl ?? ((input, init) => globalThis.fetch(input, init))
    this.timeoutMs = config.timeoutMs ?? 120_000
  }

  protected abstract buildRequest(bytes: Uint8Array, filename: string, contentType: string, request: AsrTranscribeRequest): AudioRequest

  async healthcheck(): Promise<{ ok: boolean; detail?: string }> {
    if (!this.apiKey.trim()) {
      return { ok: false, detail: 'ASR API key is not configured' }
    }
    return { ok: true, detail: `Configured (${this.model})` }
  }

  async transcribe(request: AsrTranscribeRequest): Promise<AsrTranscribeResult> {
    if (!this.apiKey.trim()) {
      throw new ZhizhiError({
        code: 'PLUGIN_UNAVAILABLE',
        message: `ASR provider "${this.providerId}" is missing API key`,
      })
    }

    const loaded = await loadMediaBytes(
      request.media,
      this.fetchImpl,
      request.signal,
    )
    const { bytes, filename, contentType } =
      request.media.kind === 'video' || loaded.contentType.startsWith('video/') || loaded.filename.endsWith('.mp4')
        ? await extractAudioTrackIfPossible(loaded, this.ffmpegPath, request.signal)
        : loaded

    return this.transcribePart(bytes, filename, contentType, request)
  }

  protected async transcribePart(
    bytes: Uint8Array, filename: string, contentType: string, request: AsrTranscribeRequest,
  ): Promise<AsrTranscribeResult> {
    request.signal?.throwIfAborted()
    const payload = this.buildRequest(bytes, filename, contentType, request)
    const timeout = AbortSignal.timeout(this.timeoutMs)
    const signal = request.signal ? AbortSignal.any([request.signal, timeout]) : timeout
    let raw: unknown
    try {
      const response = await this.fetchImpl(this.endpointUrl, {
        method: 'POST',
        redirect: 'error',
        ...payload,
        signal,
      })
      if (!response.ok) {
        await response.body?.cancel()
        throw new ZhizhiError({
          code: 'PLUGIN_UNAVAILABLE',
          message: `ASR provider returned HTTP ${response.status}`,
          retryable: response.status >= 500 || response.status === 429,
          details: { status: response.status },
        })
      }
      raw = await response.json()
    } catch (err) {
      request.signal?.throwIfAborted()
      if (err instanceof ZhizhiError) throw err
      throw new ZhizhiError({
        code: 'PLUGIN_UNAVAILABLE',
        message: timeout.aborted ? 'ASR request timed out' : 'ASR request failed',
        cause: err,
      })
    }

    const parsed = this.resultSchema.safeParse(raw)
    if (!parsed.success) {
      throw new ZhizhiError({
        code: 'SCHEMA_INVALID',
        message: 'ASR response failed schema validation',
        details: { issues: parsed.error.issues },
      })
    }

    const segments: TranscriptSegment[] = (parsed.data.segments ?? [])
      .map(seg => ({
        startSec: seg.start,
        endSec: seg.end,
        text: seg.text.trim(),
      }))
      .filter(seg => seg.text.length > 0)

    const fullText = parsed.data.text.trim() || segments.map(s => s.text).join(' ')
    return {
      providerId: this.providerId,
      fullText,
      segments,
    }
  }
}

export class OpenAiCompatibleAsrProvider extends WhisperProvider {
  readonly providerId: string
  protected readonly endpointUrl: string
  protected readonly resultSchema = WhisperVerboseResponseSchema
  protected readonly model: string

  constructor(config: OpenAiCompatibleAsrConfig) {
    super(config)
    this.providerId = config.providerId ?? 'openai-compatible-asr'
    const normalizedBase = config.baseUrl.replace(/\/+$/, '')
    this.endpointUrl = normalizedBase.endsWith('/audio/transcriptions')
      ? normalizedBase
      : `${normalizedBase}/audio/transcriptions`
    this.model = config.model
  }

  protected buildRequest(bytes: Uint8Array, filename: string, contentType: string, request: AsrTranscribeRequest): AudioRequest {
    const form = new FormData()
    const blob = new Blob([Uint8Array.from(bytes)], { type: contentType })
    form.append('file', blob, filename)
    form.append('model', this.model)
    form.append('response_format', 'verbose_json')
    if (request.languageHint) {
      form.append('language', request.languageHint)
    }
    return { headers: { Authorization: `Bearer ${this.apiKey}` }, body: form }
  }
}

export interface CloudflareWhisperConfig extends WhisperConfig {
  readonly accountId: string
  readonly gatewayId: string
}

// 仅取来源已有的标题、标签和术语作为拼写提示；不把整段简介当成说过的话。
function whisperPrompt(context: NonNullable<AsrTranscribeRequest['context']>): string | undefined {
  const clean = (text: string): string => text
    .replace(/https?:\/\/\S+|[\w.+-]{1,64}@[\w.-]+|[a-z0-9_-]{30,}/gi, ' ')
    .replace(/\s+/g, ' ').trim()
  const title = clean(context.title).slice(0, 56)
  const body = clean(context.rawBody.slice(0, 16_384).replace(/^(?:#|-\s[^：\n]{1,8}：).*/gm, ''))
  const terms = body.match(/[a-z][a-z0-9_.+#-]{1,28}(?: [a-z][a-z0-9_.+#-]{1,16})?|(?<=[「“《])\p{Script=Han}{2,12}(?=[」”》])/giu) ?? []
  const hints = new Set<string>()
  let length = 0
  for (const item of [title, ...context.topics.slice(0, 6), ...terms]) {
    const value = clean(item)
    if (!value || hints.has(value) || length + value.length + 2 > 180) continue
    hints.add(value)
    length += value.length + 2
  }
  return [...hints].join(', ') || undefined
}

export class CloudflareWhisperProvider extends WhisperProvider {
  readonly providerId = 'cloudflare-whisper-large-v3-turbo'
  protected readonly model = '@cf/openai/whisper-large-v3-turbo'
  protected readonly endpointUrl: string
  protected readonly resultSchema = z.object({
    success: z.literal(true),
    result: WhisperVerboseResponseSchema.required({ segments: true }),
  }).transform(data => data.result)
  private readonly gatewayId: string

  constructor(config: CloudflareWhisperConfig) {
    super(config)
    if (!/^[a-f0-9]{32}$/i.test(config.accountId) || !/^[a-z0-9-]+$/.test(config.gatewayId) || !this.apiKey) {
      throw new ZhizhiError({ code: 'VALIDATION_FAILED', message: 'Invalid Cloudflare ASR account, gateway or token' })
    }
    this.gatewayId = config.gatewayId
    this.endpointUrl = `https://api.cloudflare.com/client/v4/accounts/${config.accountId}/ai/run/${this.model}`
  }

  override async transcribe(request: AsrTranscribeRequest): Promise<AsrTranscribeResult> {
    const { media, signal } = request
    if (!media.durationSec || media.durationSec <= CHUNK_SECONDS) return super.transcribe(request)
    const segments: TranscriptSegment[] = []
    const text: string[] = []
    const input = media.localPath ?? await downloadMedia(media, this.fetchImpl, signal)
    for await (const part of splitAudio(input, this.ffmpegPath, signal)) {
      const result = await this.transcribePart(part.bytes, 'source.mp3', 'audio/mpeg', request)
      if (result.fullText && !result.segments.length) {
        throw new ZhizhiError({ code: 'SCHEMA_INVALID', message: 'Missing timestamps in ASR chunk' })
      }
      if (result.fullText) text.push(result.fullText)
      for (const segment of result.segments) {
        const startSec = part.startSec + segment.startSec
        const endSec = Math.min(part.startSec + segment.endSec, part.endSec)
        if (endSec >= startSec) segments.push({ startSec, endSec, text: segment.text })
      }
    }
    return { providerId: this.providerId, fullText: text.join('\n'), segments }
  }

  protected buildRequest(bytes: Uint8Array, _filename: string, _contentType: string, request: AsrTranscribeRequest): AudioRequest {
    return {
      headers: {
        Authorization: `Bearer ${this.apiKey}`,
        'cf-aig-gateway-id': this.gatewayId,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        audio: Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64'),
        language: request.languageHint,
        vad_filter: true,
        condition_on_previous_text: false,
        initial_prompt: request.context && whisperPrompt(request.context),
      }),
    }
  }
}

/**
 * 显式无 ASR 配置占位实现：用于本地零 Key 场景下的明确降级提示。
 */
export class DisabledAsrProvider implements AsrProvider {
  readonly providerId = 'asr-disabled'
  readonly supportsTimestamps = false

  async healthcheck(): Promise<{ ok: boolean; detail?: string }> {
    return { ok: false, detail: 'No external timestamped ASR provider configured' }
  }

  async transcribe(): Promise<AsrTranscribeResult> {
    throw new ZhizhiError({
      code: 'PLUGIN_UNAVAILABLE',
      message: 'No ASR provider is configured for fallback transcription',
    })
  }
}

async function loadMediaBytes(
  media: AsrMediaSource,
  fetchImpl: typeof fetch,
  signal?: AbortSignal,
): Promise<{ readonly bytes: Uint8Array; readonly filename: string; readonly contentType: string }> {
  if (media.localPath) {
    const buf = await fs.readFile(media.localPath)
    const filename = path.basename(media.localPath) || 'audio.mp3'
    return {
      bytes: new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength),
      filename,
      contentType: inferAudioContentType(filename),
    }
  }

  const res = await downloadMedia(media, fetchImpl, signal)
  const ab = await res.arrayBuffer()
  const contentType = res.headers.get('content-type') ?? (media.kind === 'audio' ? 'audio/mpeg' : 'video/mp4')
  const ext = contentType.includes('audio') ? '.mp3' : '.mp4'
  return { bytes: new Uint8Array(ab), filename: `source${ext}`, contentType }
}

async function downloadMedia(media: AsrMediaSource, fetchImpl: typeof fetch, signal?: AbortSignal): Promise<Response> {
  if (!media.remoteUrl) {
    throw new ZhizhiError({ code: 'VALIDATION_FAILED', message: 'AsrMediaSource must provide either localPath or remoteUrl' })
  }
  const timeout = AbortSignal.timeout(180_000)
  const res = await fetchRemoteMedia(media.remoteUrl, fetchImpl, {
    ...(media.downloadHeaders ? { headers: media.downloadHeaders } : {}),
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  })
  if (!res.ok || !res.body) {
    await res.body?.cancel()
    throw new ZhizhiError({
      code: 'PLUGIN_UNAVAILABLE',
      message: `Failed to download media for ASR (HTTP ${res.status})`,
      retryable: res.status >= 500,
    })
  }
  return res
}

function inferAudioContentType(filename: string): string {
  const lower = filename.toLowerCase()
  if (lower.endsWith('.mp3')) return 'audio/mpeg'
  if (lower.endsWith('.wav')) return 'audio/wav'
  if (lower.endsWith('.m4a')) return 'audio/mp4'
  if (lower.endsWith('.ogg')) return 'audio/ogg'
  if (lower.endsWith('.mp4')) return 'video/mp4'
  return 'application/octet-stream'
}

/**
 * 公共音频预处理：多数云端 ASR（如 Groq Whisper 25MB 限制、硅基流动 SenseVoice 仅支持纯音频）
 * 不接收原始 MP4 视频。遇到视频输入时自动通过本机 FFmpeg 抽出 16kHz 单声道 64kbps MP3，
 * FFmpeg 不可用时优雅保留原字节不阻断单测与兜底路径。
 */
async function extractAudioTrackIfPossible(
  loaded: { readonly bytes: Uint8Array; readonly filename: string; readonly contentType: string },
  ffmpegPath: string,
  signal?: AbortSignal,
): Promise<{ readonly bytes: Uint8Array; readonly filename: string; readonly contentType: string }> {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'zhizhi-asr-'))
  const inPath = path.join(tmpDir, loaded.filename || 'input.mp4')
  const outPath = path.join(tmpDir, 'audio.mp3')
  try {
    await fs.writeFile(inPath, loaded.bytes)
    await execFileAsync(
      ffmpegPath,
      [
        '-hide_banner',
        '-loglevel',
        'error',
        '-y',
        '-protocol_whitelist',
        'file',
        '-i',
        inPath,
        '-vn',
        '-ac',
        '1',
        '-ar',
        '16000',
        '-c:a',
        'libmp3lame',
        '-b:a',
        '64k',
        outPath,
      ],
      { timeout: 60_000, ...(signal ? { signal } : {}) },
    )
    const audioBuf = await fs.readFile(outPath)
    if (audioBuf.byteLength > 0) {
      return {
        bytes: new Uint8Array(audioBuf.buffer, audioBuf.byteOffset, audioBuf.byteLength),
        filename: 'audio.mp3',
        contentType: 'audio/mpeg',
      }
    }
    return loaded
  } catch (_err) {
    // FFmpeg missing or transcode error falls back to uploading the original payload.
    return loaded
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true })
  }
}
