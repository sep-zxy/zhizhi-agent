import { lookup } from 'node:dns/promises'
import { get as getHttp, type IncomingMessage } from 'node:http'
import { get as getHttps } from 'node:https'
import { Readability } from '@mozilla/readability'
import ipaddr from 'ipaddr.js'
import { DOMParser } from 'linkedom'
import { mintPluginId } from '@zhizhi/brand'
import { ZhizhiError } from '@zhizhi/errors'
import type { SourcePlugin } from '@zhizhi/plugin-sdk'

function unreadable(reason: string): ZhizhiError {
  return new ZhizhiError({ code: 'VALIDATION_FAILED', message: `${reason}，请改为粘贴文章正文。` })
}

function articleUrl(value: string | undefined): URL {
  const url = value && URL.parse(value)
  if (!url || !['https:', 'http:'].includes(url.protocol) || url.port || url.username || url.password
    || !url.hostname.includes('.') || url.hostname.endsWith('.local')) {
    throw unreadable('仅支持公开网页地址')
  }
  return url
}

async function readPage(url: URL, signal: AbortSignal, remaining: number): Promise<{ url: URL; html: string }> {
  signal.throwIfAborted()
  // 每次跳转都重新验证，连接固定到已验证的公网地址，禁用连接池及二次解析。
  const { address } = await lookup(url.hostname, { family: 4 })
  if (/^198\.1[89]\./.test(address)) throw unreadable('当前网络将网址解析到保留网段，无法核实网站地址')
  if (ipaddr.parse(address).range() !== 'unicast' || address === '168.63.129.16') throw unreadable('无法读取非公开地址')
  signal.throwIfAborted()
  const response = await new Promise<IncomingMessage>((resolve, reject) => {
    const get = url.protocol === 'https:' ? getHttps : getHttp
    const request = get({
      hostname: address, servername: url.hostname, agent: false, path: url.pathname + url.search, signal,
      headers: { Host: url.host, Accept: 'text/html', 'Accept-Encoding': 'identity' },
    }, resolve)
    request.once('error', reject)
  })
  try {
    const status = response.statusCode
    if (status && [301, 302, 303, 307, 308].includes(status) && response.headers.location && remaining > 0) {
      const next = articleUrl(new URL(response.headers.location, url).href)
      response.destroy()
      return await readPage(next, signal, remaining - 1)
    }
    if (status !== 200) throw unreadable(`网页返回 HTTP ${status}`)
    const type = response.headers['content-type'] ?? ''
    if (!/^text\/html\b/i.test(type)) throw unreadable('链接没有返回 HTML 正文')
    const chunks: Buffer[] = []
    let size = 0
    for await (const data of response) {
      if (!Buffer.isBuffer(data)) throw unreadable('网页内容格式异常')
      size += data.length
      if (size > 3 * 1024 * 1024) throw unreadable('网页超过 3 MB')
      chunks.push(data)
    }
    const charset = /charset=["']?([^;"'\s]+)/i.exec(type)?.[1] ?? 'utf-8'
    return { html: new TextDecoder(charset, { fatal: true }).decode(Buffer.concat(chunks)), url }
  } finally {
    response.destroy()
  }
}

export function parseWebArticle(html: string, url: URL) {
  const document = new DOMParser().parseFromString(html, 'text/html')
  Object.defineProperty(document, 'baseURI', { value: url.href })
  const article = new Readability(document, { maxElemsToParse: 40_000, disableJSONLD: true }).parse()
  const rawBody = article?.textContent?.trim().replace(/\n\s*\n/g, '\n\n')
  if (!rawBody) throw unreadable('没能提取文章内容')
  return { rawBody, title: (article?.title?.trim() || url.hostname).slice(0, 200) }
}

export const webArticlePlugin: SourcePlugin = {
  pluginId: mintPluginId('web-article'),
  displayName: '公开网页',
  mode: 'in_process',
  supportedTypes: ['web_article'],
  needsSubLoop: true,
  async healthcheck() { return { ok: true } },
  async preflight(input) {
    articleUrl(input.url)
    return { estimatedChars: 0, requiresSubLoop: true, warningMessage: '正在提取网页正文，登录后可见的内容请直接粘贴。' }
  },
  async extract(input, _tenant, runtime) {
    const timeout = AbortSignal.timeout(18_000)
    const signal = runtime?.signal ? AbortSignal.any([runtime.signal, timeout]) : timeout
    try {
      const { html, url } = await readPage(articleUrl(input.url), signal, 4)
      const { rawBody, title } = parseWebArticle(html, url)
      return {
        title: input.titleHint || title, rawBody, originKind: 'web_article', originLabel: url.hostname,
        originUrl: url.href, anchors: [], needsAsr: false, needsKeyframes: false,
      }
    } catch (error) {
      runtime?.signal?.throwIfAborted()
      if (error instanceof ZhizhiError) throw error
      throw new ZhizhiError({
        code: 'VALIDATION_FAILED', message: '公开网页读取失败，请检查链接或粘贴正文。', cause: error,
      })
    }
  },
}
