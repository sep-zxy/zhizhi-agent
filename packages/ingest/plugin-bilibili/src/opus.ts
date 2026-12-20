import { ZhizhiError } from '@zhizhi/errors'
import type { RawBinaryAsset } from '@zhizhi/plugin-sdk'
import { z } from 'zod'
import type { BilibiliWebApi } from './web-api.ts'

const MAX_OPUS_IMAGES = 20
const MAX_IMAGE_BYTES = 8 * 1024 * 1024
const IMAGE_EXTENSIONS: Readonly<Record<string, string>> = {
  'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/gif': 'gif', 'image/avif': 'avif',
}

export function mediaUrl(value: string | null | undefined): string | undefined {
  if (!value) return undefined
  const candidate = value.startsWith('//') ? `https:${value}` : value
  if (!URL.canParse(candidate)) return undefined
  const url = new URL(candidate)
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.port) return undefined
  if (!['hdslb.com', 'bilivideo.com', 'bilivideo.cn', 'biliapi.net'].some(domain =>
    url.hostname === domain || url.hostname.endsWith(`.${domain}`))) return undefined
  url.protocol = 'https:'
  return url.href
}

const TextNodeSchema = z.object({
  word: z.object({ words: z.string().nullish() }).nullish(),
  rich: z.object({ text: z.string().nullish(), orig_text: z.string().nullish() }).nullish(),
  user: z.object({ name: z.string().nullish(), uname: z.string().nullish() }).nullish(),
  formula: z.object({ latex: z.string().nullish(), text: z.string().nullish() }).nullish(),
})
const LinkInfoSchema = z.object({
  title: z.string().nullish(), desc: z.string().nullish(), jump_url: z.string().nullish(),
  url: z.string().nullish(), uri: z.string().nullish(),
})
const ParagraphSchema = z.object({
  text: z.object({ nodes: z.array(TextNodeSchema).nullish() }).nullish(),
  heading: z.object({ level: z.number().int().nullish(), nodes: z.array(TextNodeSchema).nullish() }).nullish(),
  code: z.object({ lang: z.string().nullish(), content: z.string().nullish() }).nullish(),
  pic: z.object({ pics: z.array(z.object({ url: z.string(), comment: z.string().nullish() })).nullish() }).nullish(),
  list: z.object({
    style: z.number().nullish(),
    children: z.array(z.object({ children: z.array(z.unknown()).nullish() })).nullish(),
  }).nullish(),
  link_card: z.object({ card: z.record(z.string(), z.unknown()).nullish() }).nullish(),
})
const OpusStateSchema = z.object({ detail: z.object({ modules: z.array(z.object({
  module_title: z.object({ text: z.string().nullish() }).nullish(),
  module_author: z.object({ name: z.string().nullish() }).nullish(),
  module_content: z.object({ paragraphs: z.array(z.unknown()).nullish() }).nullish(),
})) }) })

function extractState(html: string): string | undefined {
  const start = /window\.__INITIAL_STATE__\s*=\s*\{/.exec(html)
  if (!start) return undefined
  const offset = start.index + start[0].length - 1
  let depth = 1
  let inString = false
  let escaped = false
  for (let i = offset + 1; i < html.length; i += 1) {
    const char = html[i]
    if (inString) {
      if (escaped) escaped = false
      else if (char === '\\') escaped = true
      else if (char === '"') inString = false
    } else if (char === '"') inString = true
    else if (char === '{') depth += 1
    else if (char === '}' && --depth === 0) return html.slice(offset, i + 1)
  }
  return undefined
}

function renderText(nodes: readonly z.infer<typeof TextNodeSchema>[] | null | undefined): string {
  return (nodes ?? []).map(node => node.word?.words ?? node.rich?.text ?? node.rich?.orig_text
    ?? node.user?.name ?? node.user?.uname ?? node.formula?.latex ?? node.formula?.text ?? '').join('').trim()
}

type OpusImage = { readonly url: string; readonly caption: string }
type OpusBlock = string | OpusImage

function renderLink(card: Record<string, unknown>): string | undefined {
  for (const key of ['eva3_video', 'eva3_opus', 'common', 'ugc', 'opus']) {
    const candidate = z.object({ info: LinkInfoSchema.nullish() }).and(LinkInfoSchema).safeParse(card[key])
    if (!candidate.success) continue
    const info = candidate.data.info ?? candidate.data
    const title = info.title?.trim() || info.desc?.trim()
    if (!title) continue
    const href = info.jump_url ?? info.url ?? info.uri
    const url = href ? URL.parse(href.startsWith('//') ? `https:${href}` : href) : null
    if (!url || !['http:', 'https:'].includes(url.protocol) || url.username || url.password) return title
    return `[${title.replace(/[\r\n[\]\\]/g, ' ')}](<${url.href}>)`
  }
  return undefined
}

function renderParagraph(raw: unknown, depth = 0): OpusBlock[] {
  const parsed = ParagraphSchema.safeParse(raw)
  if (!parsed.success) return []
  const paragraph = parsed.data
  if (paragraph.heading) {
    const text = renderText(paragraph.heading.nodes)
    return text ? [`${'#'.repeat(Math.min(6, Math.max(1, paragraph.heading.level ?? 2)))} ${text}`] : []
  }
  if (paragraph.code?.content) {
    const fence = '`'.repeat(Math.max(3, ...[...paragraph.code.content.matchAll(/`+/g)].map(match => match[0].length + 1)))
    const lang = paragraph.code.lang?.replace(/[^\w+-]/g, '') ?? ''
    return [`${fence}${lang}\n${paragraph.code.content}\n${fence}`]
  }
  if (paragraph.pic) {
    return (paragraph.pic.pics ?? []).flatMap((pic) => {
      const url = mediaUrl(pic.url)
      return url ? [{ url, caption: pic.comment?.trim() || 'B 站图文配图' }] : []
    })
  }
  if (paragraph.list && depth < 8) {
    return (paragraph.list.children ?? []).flatMap((item, index) => {
      const blocks = (item.children ?? []).flatMap(child => renderParagraph(child, depth + 1))
      return blocks.map(block => typeof block === 'string'
        ? `${'  '.repeat(depth)}${paragraph.list?.style === 1 ? `${index + 1}.` : '-'} ${block}`
        : block)
    })
  }
  if (paragraph.link_card?.card) {
    const link = renderLink(paragraph.link_card.card)
    if (link) return [link]
  }
  const text = renderText(paragraph.text?.nodes)
  return text ? [text] : []
}

async function imageAsset(api: BilibiliWebApi, image: OpusImage, index: number, signal?: AbortSignal): Promise<RawBinaryAsset | undefined> {
  try {
    const response = await api.request(image.url, signal)
    const contentType = response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() ?? ''
    const extension = IMAGE_EXTENSIONS[contentType]
    if (!response.ok || !extension || !response.body || Number(response.headers.get('content-length')) > MAX_IMAGE_BYTES) {
      await response.body?.cancel()
      return undefined
    }
    const reader = response.body.getReader()
    let size = 0
    const parts: Uint8Array[] = []
    try {
      for (;;) {
        const part = await reader.read()
        if (part.done) break
        const value: unknown = part.value
        if (!(value instanceof Uint8Array)) {
          await reader.cancel()
          return undefined
        }
        size += value.byteLength
        if (size > MAX_IMAGE_BYTES) {
          await reader.cancel()
          return undefined
        }
        parts.push(value)
      }
    } finally {
      reader.releaseLock()
    }
    if (!size) return undefined
    const data = new Uint8Array(size)
    let offset = 0
    for (const part of parts) {
      data.set(part, offset)
      offset += part.length
    }
    return { name: `bilibili-opus-${index}.${extension}`, data, contentType, caption: image.caption }
  } catch (_error) {
    signal?.throwIfAborted()
    return undefined
  }
}

export async function readOpus(api: BilibiliWebApi, originUrl: string, signal?: AbortSignal): Promise<{
  readonly title: string; readonly author: string; readonly markdown: string; readonly binaryAssets: RawBinaryAsset[]
}> {
  const response = await api.request(originUrl, signal)
  if (!response.ok) {
    await response.body?.cancel()
    throw new ZhizhiError({ code: 'PLUGIN_UNAVAILABLE', message: `B 站图文页面返回 HTTP ${response.status}`, retryable: true })
  }
  const text = extractState(await response.text())
  const state = OpusStateSchema.safeParse(text ? JSON.parse(text) : undefined)
  if (!state.success) throw new ZhizhiError({ code: 'SCHEMA_INVALID', message: '未能读取 B 站图文正文' })
  const modules = state.data.detail.modules
  const title = modules.flatMap(module => module.module_title?.text?.trim() || [])[0] ?? 'B 站图文'
  const author = modules.flatMap(module => module.module_author?.name?.trim() || [])[0] ?? 'B 站作者'
  const blocks = modules.flatMap(module => module.module_content?.paragraphs ?? []).flatMap(paragraph => renderParagraph(paragraph))
  const binaryAssets: RawBinaryAsset[] = []
  const markdown: string[] = []
  let imageNumber = 0
  for (const block of blocks) {
    if (typeof block === 'string') markdown.push(block)
    else if (imageNumber < MAX_OPUS_IMAGES) {
      const asset = await imageAsset(api, block, ++imageNumber, signal)
      if (asset) {
        binaryAssets.push(asset)
        markdown.push(`![${block.caption.replace(/[\r\n[\]\\]/g, ' ')}](asset://${asset.name})`)
      }
    }
  }
  if (!markdown.length) throw new ZhizhiError({ code: 'SCHEMA_INVALID', message: 'B 站图文没有可用的正文或配图' })
  return { title, author, markdown: markdown.join('\n\n'), binaryAssets }
}
