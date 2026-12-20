import { mintPluginId } from '@zhizhi/brand'
import type { AsrMediaSource, TranscriptSegment } from '@zhizhi/cap-asr'
import type { TenantContext } from '@zhizhi/contracts'
import { ZhizhiError, isZhizhiError } from '@zhizhi/errors'
import type { PluginExtractRuntime, PreflightEstimate, RawExtractedBundle, RawIngestInput, SourcePlugin } from '@zhizhi/plugin-sdk'
import { z } from 'zod'
import { mediaUrl, readOpus } from './opus.ts'
import { BilibiliWebApi, DOWNLOAD_HEADERS } from './web-api.ts'

export const BILIBILI_PLUGIN_ID = mintPluginId('bilibili')

const SHARE_HOSTS = new Set(['b23.tv', 'www.bilibili.com', 'm.bilibili.com', 'bilibili.com', 't.bilibili.com'])
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308])
const MAX_REDIRECTS = 3
const BVID = /^BV[\da-z]{10}$/i
const VIDEO_ID = /^(BV[\da-z]{10}|av\d+)$/i
const DEFAULT_TIMEOUT_MS = 10_000

type Work = { readonly type: 'video'; readonly id: string; readonly part: number } | { readonly type: 'opus'; readonly id: string }

function normalizeShareUrl(value: string, base?: URL): URL | undefined {
  if (!URL.canParse(value, base?.href)) return undefined
  const url = new URL(value, base)
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.port || !SHARE_HOSTS.has(url.hostname)) return undefined
  url.protocol = 'https:'
  return url
}

function readWork(url: URL): Work | undefined {
  if (url.hostname === 'b23.tv') return undefined
  const video = /^\/video\/([^/]+)\/?$/.exec(url.pathname)?.[1]
  if (video && VIDEO_ID.test(video)) {
    const part = Number(url.searchParams.get('p') ?? '1')
    if (!Number.isSafeInteger(part) || part < 1) return undefined
    const id = video.slice(0, 2).toLowerCase() === 'av' ? `av${video.slice(2)}` : `BV${video.slice(2)}`
    return { type: 'video', id, part }
  }
  const opus = /^(?:\/(?:opus|dynamic))?\/(\d+)\/?$/.exec(url.pathname)?.[1]
  if (opus && (url.hostname === 't.bilibili.com' || /^\/(?:opus|dynamic)\//.test(url.pathname))) return { type: 'opus', id: opus }
  return undefined
}

export function extractBilibiliUrlFromText(text: string): string | undefined {
  const sharePattern = /(?:https?:\/\/|(?<![a-z\d._/@:-]))(?:b23\.tv|(?:www\.|m\.|t\.)?bilibili\.com)\/[^\s<>"'`，。！？、；：《》（）【】「」『』…]+/gi
  for (const [match] of text.matchAll(sharePattern)) {
    const candidate = match.replace(/[,.!?;:)\]}]+$/u, '')
    const url = normalizeShareUrl(candidate.includes('://') ? candidate : `https://${candidate}`)
    if (!url) continue
    const shortLink = url.hostname === 'b23.tv' && /^\/[\w-]+\/?$/.test(url.pathname)
    if (shortLink || readWork(url)) return url.href
  }
  const id = text.trim()
  return VIDEO_ID.test(id) ? `https://www.bilibili.com/video/${id}` : undefined
}

function inputUrl(input: RawIngestInput): string | undefined {
  return (input.url ? extractBilibiliUrlFromText(input.url) : undefined)
    ?? (input.rawText ? extractBilibiliUrlFromText(input.rawText) : undefined)
}

const MetadataSchema = z.object({
  bvid: z.string().regex(BVID),
  title: z.string().trim().min(1),
  cid: z.number().int().positive(),
  duration: z.number().positive().optional(),
  pic: z.string().optional(),
  desc: z.string().optional(),
  owner: z.object({ name: z.string().trim().min(1) }).optional(),
  pages: z.array(z.object({
    cid: z.number().int().positive(),
    page: z.number().int().positive(),
    part: z.string().optional(),
    duration: z.number().positive().optional(),
  })).optional(),
  stat: z.object({
    view: z.number().optional(), like: z.number().optional(), favorite: z.number().optional(), reply: z.number().optional(),
  }).optional(),
  tags: z.array(z.object({ tag_name: z.string() })).optional(),
})
const TagsSchema = z.array(z.object({ tag_name: z.string() }))
const SubtitleListSchema = z.object({
  need_login_subtitle: z.boolean().optional(),
  subtitle: z.object({
    subtitles: z.array(z.object({ lan: z.string(), subtitle_url: z.string().nullish() })).nullish(),
  }).nullish(),
})
const CaptionsSchema = z.object({
  body: z.array(z.object({ from: z.number().nonnegative(), to: z.number().nonnegative(), content: z.string().trim() })),
})
const StreamSchema = z.object({
  baseUrl: z.string().optional(), base_url: z.string().optional(), url: z.string().optional(), bandwidth: z.number().optional(),
})
const PlayUrlSchema = z.object({
  dash: z.object({
    audio: z.array(StreamSchema).nullish(),
    video: z.array(StreamSchema.extend({ height: z.number().optional() })).nullish(),
  }).nullish(),
  durl: z.array(StreamSchema).optional(),
})

export interface BilibiliPluginConfig {
  readonly fetchImpl?: typeof fetch
  readonly timeoutMs?: number
  readonly now?: () => number
}

export class BilibiliSourcePlugin implements SourcePlugin {
  readonly pluginId = BILIBILI_PLUGIN_ID
  readonly displayName = 'B 站内容采集插件'
  readonly mode = 'in_process'
  readonly supportedTypes = ['video_note'] as const
  readonly needsSubLoop = true
  private readonly api: BilibiliWebApi

  constructor(config: BilibiliPluginConfig = {}) {
    const timeoutMs = config.timeoutMs ?? DEFAULT_TIMEOUT_MS
    this.api = new BilibiliWebApi(config.fetchImpl ?? ((input, init) => fetch(input, init)), timeoutMs, config.now ?? Date.now)
  }

  match(input: RawIngestInput): boolean {
    return input.sourceType === 'video_note' && inputUrl(input) !== undefined
  }

  async healthcheck(): Promise<{ ok: boolean; detail: string }> {
    return { ok: true, detail: 'Bilibili in-process plugin ready' }
  }

  async preflight(input: RawIngestInput, _tenant: TenantContext): Promise<PreflightEstimate> {
    if (!this.match(input)) throw new ZhizhiError({ code: 'VALIDATION_FAILED', message: '未识别到 B 站视频或图文链接' })
    return { estimatedChars: 6_000, requiresSubLoop: true }
  }

  async extract(input: RawIngestInput, _tenant: TenantContext, runtime?: PluginExtractRuntime): Promise<RawExtractedBundle> {
    const url = inputUrl(input)
    if (!url || input.sourceType !== 'video_note') {
      throw new ZhizhiError({ code: 'VALIDATION_FAILED', message: '未识别到 B 站视频或图文链接' })
    }
    const signal = runtime?.signal
    try {
      await runtime?.onProgress?.('fetching_meta', 15, '正在读取 B 站来源')
      const work = await this.resolveWork(new URL(url), signal)
      if (work.type === 'video') return await this.extractVideo(work, input.titleHint, runtime)
      const originUrl = `https://www.bilibili.com/opus/${work.id}`
      await runtime?.onProgress?.('downloading_media', 50, '正在下载 B 站图文配图')
      const opus = await readOpus(this.api, originUrl, signal)
      const title = (input.titleHint?.trim() || opus.title).slice(0, 200)
      return {
        title,
        originUrl,
        originKind: 'bilibili_opus',
        originLabel: `B 站图文 · ${opus.author}`,
        anchors: [`opus:${work.id}`],
        rawBody: `# ${title}\n\n${opus.markdown}`,
        binaryAssets: opus.binaryAssets,
        needsAsr: false,
        needsKeyframes: false,
      }
    } catch (cause) {
      signal?.throwIfAborted()
      if (isZhizhiError(cause)) throw cause
      if (cause instanceof z.ZodError || cause instanceof SyntaxError) {
        throw new ZhizhiError({ code: 'SCHEMA_INVALID', message: 'B 站来源数据格式无法识别' })
      }
      throw new ZhizhiError({ code: 'PLUGIN_UNAVAILABLE', message: '暂时无法读取 B 站来源，请稍后重试', retryable: true })
    }
  }

  private async resolveWork(url: URL, signal?: AbortSignal): Promise<Work> {
    let current = url
    for (let hops = 0; ; hops += 1) {
      const work = readWork(current)
      if (work) return work
      if (hops === MAX_REDIRECTS) break
      const response = await this.api.request(current.href, signal, 'manual')
      await response.body?.cancel()
      const location = response.headers.get('location')
      if (!REDIRECT_STATUSES.has(response.status) || !location) break
      const next = normalizeShareUrl(location, current)
      if (!next) break
      current = next
    }
    throw new ZhizhiError({ code: 'VALIDATION_FAILED', message: 'B 站分享短链未指向受支持的站内作品' })
  }

  private async extractVideo(work: Extract<Work, { type: 'video' }>, titleHint: string | undefined, runtime?: PluginExtractRuntime): Promise<RawExtractedBundle> {
    const signal = runtime?.signal
    const lookup = work.id.startsWith('av') ? `aid=${work.id.slice(2)}` : `bvid=${work.id}`
    const metadata = await this.api.json(`/x/web-interface/view?${lookup}`, MetadataSchema, signal)
    const page = metadata.pages?.find(item => item.page === work.part)
    if (!page && work.part > 1) throw new ZhizhiError({ code: 'VALIDATION_FAILED', message: `视频没有第 ${work.part} 个分 P` })
    const durationSec = page?.duration ?? metadata.duration
    const params = { bvid: metadata.bvid, cid: String(page?.cid ?? metadata.cid) }
    const originUrl = `https://www.bilibili.com/video/${metadata.bvid}${work.part > 1 ? `/?p=${work.part}` : ''}`
    const title = (titleHint?.trim() || metadata.title).slice(0, 200)
    const author = metadata.owner?.name ?? 'B 站作者'
    const fallbackCoverUrl = mediaUrl(metadata.pic)
    const cookie = await this.api.cookie(await runtime?.resolveIntegrationSecret?.('bilibili_cookie'), signal)
    await runtime?.onProgress?.('downloading_media', 45, '正在读取 B 站字幕与媒体')
    const [transcript, tags] = await Promise.all([
      this.readTranscript(params, cookie, signal),
      this.readTags(metadata, signal),
    ])
    const dash = (await this.playStreams({ ...params, fnval: '16' }, cookie, signal))?.dash
    const audioUrl = transcript.length ? undefined : firstMediaUrl(
      [...(dash?.audio ?? [])].sort((a, b) => (a.bandwidth ?? 0) - (b.bandwidth ?? 0)),
    )
    // 优先选清晰的独立视频轨，避免低清画面中读不清操作文字。
    const videoUrl = firstMediaUrl((dash?.video ?? []).filter(item => item.height && item.height <= 720)
      .sort((a, b) => (b.height ?? 0) - (a.height ?? 0) || (b.bandwidth ?? 0) - (a.bandwidth ?? 0)))
    const muxedUrl = !videoUrl || (!audioUrl && !transcript.length)
      ? firstMediaUrl((await this.playStreams({ ...params, qn: '16', fnval: '1' }, cookie, signal))?.durl ?? [])
      : undefined
    const frameUrl = videoUrl ?? muxedUrl
    const frameMediaRef = this.reference(frameUrl, 'video', durationSec)
    const mediaRef = this.reference(audioUrl, 'audio', durationSec) ?? this.reference(muxedUrl, 'video', durationSec)
    const counts = [
      ['播放', metadata.stat?.view], ['点赞', metadata.stat?.like], ['收藏', metadata.stat?.favorite], ['评论', metadata.stat?.reply],
    ].flatMap(([label, count]) => typeof count === 'number' ? [`${label} ${count}`] : [])
    const warnings = transcript.length ? [] : [mediaRef ? '未取得 B 站原生字幕，改用音频转写' : '未取得 B 站原生字幕或可转写媒体，仅整理视频简介']
    return {
      title,
      originUrl,
      originKind: 'bilibili_video',
      originLabel: `B 站视频 · ${author}`,
      anchors: [`bvid:${metadata.bvid}`, `P${work.part}`, ...(durationSec ? [`duration:${durationSec}s`] : [])],
      rawBody: [
        `# ${title}`, '', `- UP 主：${author}`, `- 原始链接：${originUrl}`,
        ...(page?.part ? [`- 分 P：${page.part}`] : []),
        ...(tags.length ? [`- 标签：${tags.join('、')}`] : []),
        ...(counts.length ? [`- 互动数据：${counts.join(' · ')}`] : []),
        '', '## 视频简介', '', metadata.desc?.trim() || '（无简介）',
      ].join('\n'),
      candidateTopics: tags,
      ...(fallbackCoverUrl ? { fallbackCoverUrl, fallbackCoverHeaders: DOWNLOAD_HEADERS } : {}),
      ...(frameMediaRef ? { frameMediaRef } : {}),
      ...(mediaRef ? { mediaRef } : {}),
      ...(transcript.length ? { transcript } : {}),
      warnings,
      needsAsr: !transcript.length,
      needsKeyframes: true,
    }
  }

  private reference(remoteUrl: string | undefined, kind: 'audio' | 'video', durationSec: number | undefined): AsrMediaSource | undefined {
    return remoteUrl ? { kind, remoteUrl, downloadHeaders: DOWNLOAD_HEADERS, ...(durationSec ? { durationSec } : {}) } : undefined
  }

  private async readTags(metadata: z.infer<typeof MetadataSchema>, signal?: AbortSignal): Promise<string[]> {
    let tags = metadata.tags
    if (!tags) {
      try {
        tags = await this.api.json(`/x/tag/archive/tags?bvid=${metadata.bvid}`, TagsSchema, signal)
      } catch (_error) {
        signal?.throwIfAborted()
        tags = []
      }
    }
    return [...new Set(tags.map(tag => tag.tag_name.trim()).filter(Boolean))]
  }

  private async readTranscript(
    params: Record<string, string>, cookie: string | undefined, signal?: AbortSignal,
  ): Promise<TranscriptSegment[]> {
    const preference = ['ai-zh', 'zh-CN', 'ai-en']
    let subtitles: z.infer<typeof SubtitleListSchema>
    try {
      subtitles = await this.api.signed('/x/player/wbi/v2', params, SubtitleListSchema, cookie, signal)
    } catch (_error) {
      signal?.throwIfAborted()
      return []
    }
    const candidates = [...(subtitles.subtitle?.subtitles ?? [])].sort((a, b) => {
      const rank = (language: string): number => {
        const index = preference.indexOf(language)
        return index < 0 ? preference.length : index
      }
      return rank(a.lan) - rank(b.lan)
    })
    for (const candidate of candidates) {
      const url = mediaUrl(candidate.subtitle_url)
      if (!url) continue
      try {
        const response = await this.api.request(url, signal)
        if (!response.ok) {
          await response.body?.cancel()
          continue
        }
        const { body } = CaptionsSchema.parse(await response.json())
        const segments = body.filter(item => item.content && item.to >= item.from)
          .map(item => ({ startSec: item.from, endSec: item.to, text: item.content }))
          .sort((a, b) => a.startSec - b.startSec)
        if (segments.length) return segments
      } catch (_error) {
        signal?.throwIfAborted()
        // 其他字幕仍有机会，全部失败后再尝试音频转写。
      }
    }
    return []
  }

  private async playStreams(
    params: Record<string, string>, cookie: string | undefined, signal: AbortSignal | undefined,
  ): Promise<z.infer<typeof PlayUrlSchema> | undefined> {
    try {
      return await this.api.signed('/x/player/wbi/playurl', params, PlayUrlSchema, cookie, signal)
    } catch (_error) {
      signal?.throwIfAborted()
      // 媒体接口失败时仍可用封面或简介完成降级采集。
    }
    return undefined
  }
}

function firstMediaUrl(streams: readonly z.infer<typeof StreamSchema>[]): string | undefined {
  for (const item of streams) {
    const url = mediaUrl(item.baseUrl ?? item.base_url ?? item.url)
    if (url) return url
  }
  return undefined
}

export function createBilibiliPlugin(config?: BilibiliPluginConfig): BilibiliSourcePlugin {
  return new BilibiliSourcePlugin(config)
}
