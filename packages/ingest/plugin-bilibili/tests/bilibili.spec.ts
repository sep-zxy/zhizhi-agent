import { mintUserId } from '@zhizhi/brand'
import type { TenantContext } from '@zhizhi/contracts'
import { describe, expect, it, vi } from 'vitest'
import { createBilibiliPlugin, extractBilibiliUrlFromText } from '../src/index.ts'

const tenant: TenantContext = { userId: mintUserId(), role: 'user' }
const bvid = 'BV1ab411c7df'
const video = `https://www.bilibili.com/video/${bvid}`
const subtitleCdn = 'https://aisubtitle.hdslb.com/caption.json'
const audioCdn = 'https://audio.bilivideo.com/track.m4s'
const frameCdn = 'https://video.bilivideo.com/stream.mp4'
const coverCdn = 'https://i0.hdslb.com/cover.jpg'
const now = () => 1_702_204_169_000

function api(data: unknown, code = 0): Response {
  return Response.json({ code, data })
}

function fetchFixture(options: { readonly subtitles?: boolean; readonly lowVideo?: boolean } = {}) {
  return vi.fn<typeof fetch>(async (input) => {
    const url = new URL(String(input))
    if (url.href === subtitleCdn) return Response.json({ body: [{ from: 1, to: 3, content: ' 原生字幕 ' }] })
    if (url.pathname === '/x/web-interface/view') {
      return api({ bvid, cid: 101, title: '示例视频', desc: '这是简介', pic: coverCdn, owner: { name: '作者' }, tags: [{ tag_name: '学习' }],
        pages: [{ cid: 101, page: 1, duration: 56 }, { cid: 102, page: 2, part: '下一章', duration: 12 }] })
    }
    if (url.pathname === '/x/frontend/finger/spi') return api({ b_3: 'anonymous-device' })
    if (url.pathname === '/x/web-interface/nav') return api({
      wbi_img: {
        img_url: 'https://i0.hdslb.com/bfs/wbi/7cd084941338484aae1ad9425b84077c.png',
        sub_url: 'https://i0.hdslb.com/bfs/wbi/4932caff0ff746eab6f01bf08b70ac45.png',
      },
    }, -101)
    if (url.pathname === '/x/player/wbi/v2') return options.subtitles
      ? api({ subtitle: { subtitles: [
        { lan: 'ai-en', subtitle_url: 'https://aisubtitle.hdslb.com/en.json' },
        { lan: 'zh-CN', subtitle_url: null },
        { lan: 'ai-zh', subtitle_url: '//aisubtitle.hdslb.com/caption.json' },
      ] } })
      : api({ need_login_subtitle: true, subtitle: { subtitles: [] } })
    if (url.pathname === '/x/player/wbi/playurl') return url.searchParams.get('fnval') === '16'
      ? api({ dash: { ...(options.subtitles && options.lowVideo ? { video: [
        { height: 360, baseUrl: 'https://video.bilivideo.com/low.m4s' }, { height: 480, baseUrl: frameCdn },
      ] } : {}), audio: [{ baseUrl: 'https://audio.bilivideo.com/high.m4s', bandwidth: 256 }, { base_url: audioCdn, bandwidth: 64 }] } })
      : api(options.lowVideo ? { durl: [{ url: frameCdn }] } : {})
    return new Response(null, { status: 404 })
  })
}

describe('B 站采集插件', () => {
  it('展开三次站内短链并拦截非白名单跳转', async () => {
    const fixture = fetchFixture()
    const shortLinkFetch = vi.fn<typeof fetch>(async (input, init) => {
      const url = new URL(String(input))
      if (url.hostname !== 'b23.tv') return fixture(input, init)
      const targets: Record<string, string> = {
        '/a': '/b', '/b': '/c', '/c': `${video}/?p=2`, '/blocked': 'https://example.org/video',
        '/over': '/loop', '/loop': '/loop',
      }
      const target = targets[url.pathname]
      expect(init?.redirect).toBe('manual')
      return new Response(null, { status: 302, ...(target ? { headers: { Location: target } } : {}) })
    })
    const plugin = createBilibiliPlugin({ fetchImpl: shortLinkFetch, now })
    const bundle = await plugin.extract({ sourceType: 'video_note', rawText: '分享这个视频 https://b23.tv/a。' }, tenant)
    expect(bundle.anchors).toContain('P2')
    expect(bundle.originUrl).toBe(`${video}/?p=2`)
    expect(shortLinkFetch.mock.calls.slice(0, 3).map(([url]) => url)).toEqual(['https://b23.tv/a', 'https://b23.tv/b', 'https://b23.tv/c'])
    await expect(plugin.extract({ sourceType: 'video_note', url: 'https://b23.tv/blocked' }, tenant)).rejects.toMatchObject({ code: 'VALIDATION_FAILED' })
    expect(shortLinkFetch.mock.calls.some(([url]) => String(url).includes('example.org'))).toBe(false)
    shortLinkFetch.mockClear()
    await expect(plugin.extract({ sourceType: 'video_note', url: 'https://b23.tv/over' }, tenant)).rejects.toMatchObject({ code: 'VALIDATION_FAILED' })
    expect(shortLinkFetch).toHaveBeenCalledTimes(3)
    expect(extractBilibiliUrlFromText(`https://notbilibili.com/video/${bvid}`)).toBeUndefined()
    expect(extractBilibiliUrlFromText('av1234')).toBe('https://www.bilibili.com/video/av1234')
  })

  it('使用 WBI 签名与匿名设备指纹且只向站内 API 发送租户凭证', async () => {
    const fetchImpl = fetchFixture({ subtitles: true })
    const plugin = createBilibiliPlugin({ fetchImpl, now })
    const resolveIntegrationSecret = vi.fn(async () => JSON.stringify({ sessdata: 'example%2Csession', biliJct: 'fake1', dedeUserId: '123' }))
    await plugin.extract({ sourceType: 'video_note', url: video }, tenant, { resolveIntegrationSecret })
    await plugin.extract({ sourceType: 'video_note', url: video }, tenant)
    expect(resolveIntegrationSecret).toHaveBeenCalledWith('bilibili_cookie')
    const signed = fetchImpl.mock.calls.filter(([target]) => String(target).includes('/x/player/wbi/v2'))
    expect(signed.map(([target]) => new URL(String(target)).searchParams.get('wts'))).toEqual(['1702204169', '1702204169'])
    expect(new URL(String(signed[0]?.[0])).searchParams.get('w_rid')).toBe('18d712f7632b2179f50ac56f43095af3')
    expect(new Headers(signed[0]?.[1]?.headers).get('cookie')).toBe('buvid3=anonymous-device; SESSDATA=example%2Csession; bili_jct=fake1; DedeUserID=123')
    expect(new Headers(signed[1]?.[1]?.headers).get('cookie')).toBe('buvid3=anonymous-device')
    expect(fetchImpl.mock.calls.filter(([target]) => String(target).includes('/x/web-interface/nav'))).toHaveLength(1)
    expect(new Headers(fetchImpl.mock.calls.find(([target]) => target === subtitleCdn)?.[1]?.headers).has('cookie')).toBe(false)
  })

  it('优先读取 ai-zh BCC 字幕，再提供定向截帧视频', async () => {
    const fetchImpl = fetchFixture({ subtitles: true, lowVideo: true })
    const result = await createBilibiliPlugin({ fetchImpl, now }).extract({ sourceType: 'video_note', url: `${video}/?p=2` }, tenant)
    expect(result.transcript).toEqual([{ startSec: 1, endSec: 3, text: '原生字幕' }])
    expect(result.needsAsr).toBe(false)
    expect(result.frameMediaRef).toMatchObject({ kind: 'video', remoteUrl: frameCdn, durationSec: 12 })
    expect(result.fallbackCoverUrl).toBe(coverCdn)
    expect(fetchImpl.mock.calls.some(([url]) => String(url).includes('fnval=1&'))).toBe(false)
  })

  it('字幕需登录时选择最小 DASH 音频并保留视频截帧与封面兜底', async () => {
    const fetchImpl = fetchFixture({ lowVideo: true })
    const result = await createBilibiliPlugin({ fetchImpl, now }).extract({ sourceType: 'video_note', url: video }, tenant)
    expect(result.needsAsr).toBe(true)
    expect(result.mediaRef).toMatchObject({ kind: 'audio', remoteUrl: audioCdn, downloadHeaders: { Referer: 'https://www.bilibili.com/' } })
    expect(result.frameMediaRef).toMatchObject({ kind: 'video', remoteUrl: frameCdn })
    expect(result.fallbackCoverUrl).toBe(coverCdn)
  })

  it('从 opus 页面提取正文和原图', async () => {
    // 真实 Opus SSR 会把未使用的模块、段落和节点字段显式设为 null。
    const emptyModule = { module_title: null, module_author: null, module_content: null }
    const emptyParagraph = { text: null, heading: null, code: null, pic: null, list: null, link_card: null }
    const state = { detail: { modules: [
      { ...emptyModule, module_title: { text: '图文标题' } }, { ...emptyModule, module_author: { name: '图文作者' } },
      { ...emptyModule, module_content: { paragraphs: [
        { ...emptyParagraph, para_type: 1, text: { nodes: [{ word: { words: '原始段落 {仍在正文}' }, rich: null, user: null, formula: null }] } },
        { ...emptyParagraph, para_type: 6, link_card: { card: { common: { info: { title: '参考资料', url: 'https://example.test/reference' } } } } },
        { ...emptyParagraph, para_type: 2, pic: { pics: [{ url: '//i0.hdslb.com/opus.png', comment: '证据图片' }] } },
      ] } },
    ] } }
    const fetchImpl = vi.fn<typeof fetch>(async input => String(input).endsWith('/opus.png')
      ? new Response(new Uint8Array([1, 2, 3]), { headers: { 'Content-Type': 'image/png' } })
      : new Response(`<script>window.__INITIAL_STATE__ = ${JSON.stringify(state)};</script>`))
    const result = await createBilibiliPlugin({ fetchImpl }).extract({ sourceType: 'video_note', url: 'https://www.bilibili.com/opus/89235' }, tenant)
    expect(result).toMatchObject({ title: '图文标题', originKind: 'bilibili_opus', needsAsr: false })
    expect(result.rawBody).toContain('原始段落 {仍在正文}')
    expect(result.rawBody).toContain('[参考资料](<https://example.test/reference>)')
    expect(result.rawBody).toContain('![证据图片](asset://bilibili-opus-1.png)')
    expect(result.binaryAssets).toEqual([{ name: 'bilibili-opus-1.png', data: new Uint8Array([1, 2, 3]), caption: '证据图片', contentType: 'image/png' }])
  })
})
