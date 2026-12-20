import { describe, expect, it, vi } from 'vitest'
import {
  applyCanvasOperation,
  collectPinnedSlotIds,
  classifySource,
  parseSseDataLine,
  toggleSlotPin,
  ZhizhiApiClient,
  ZhizhiApiError,
} from '@zhizhi/client-core'
import type { CanvasSlotState } from '@zhizhi/contracts'

describe('client-core zero-DOM state helpers', () => {
  const baseSlot: CanvasSlotState = {
    slotId: 'slot_a',
    cardType: 'wiki_card_viewer',
    title: 'Original',
    isPinned: false,
    payload: { v: 1 },
    updatedAt: '2026-11-27T00:00:00.000Z',
  }

  it('protects pinned slots from mount_card and clear_slot', () => {
    const pinned = toggleSlotPin([baseSlot], 'slot_a')
    expect(collectPinnedSlotIds(pinned)).toEqual(['slot_a'])

    const afterMount = applyCanvasOperation(pinned, {
      op: 'mount_card',
      slotId: 'slot_a',
      cardType: 'quiz_mcq_card',
      title: 'Attempted overwrite',
      payload: {},
    })
    expect(afterMount[0]?.title).toBe('Original')

    const afterClear = applyCanvasOperation(pinned, { op: 'clear_slot', slotId: 'slot_a' })
    expect(afterClear).toHaveLength(1)
  })

  it('区分平台分享、文章地址和附带普通参考链接的笔记', () => {
    expect(classifySource('帮我总结 https://example.com/post')).toMatchObject({
      sourceType: 'web_article', url: 'https://example.com/post',
    })
    expect(classifySource('复制打开抖音 https://v.douyin.com/test/ 详情').sourceType).toBe('video_note')
    expect(classifySource('BV1234567890').sourceType).toBe('video_note')
    expect(classifySource('事务重试记录，参考 https://example.com/post').sourceType).toBe('chat_excerpt')
  })

  it('parses valid SSE data lines and ignores malformed payloads', () => {
    const ev = parseSseDataLine('data: {"type":"text_delta","delta":"hello"}')
    expect(ev).toEqual({ type: 'text_delta', delta: 'hello' })
    expect(parseSseDataLine('data: [DONE]')).toBeNull()
  })

  it('calls plugins, ingest, and error envelopes cleanly via ZhizhiApiClient', async () => {
    const fetchImpl = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({
        plugins: [
          {
            pluginId: 'douyin',
            displayName: '抖音插件',
            mode: 'in_process',
            supportedTypes: ['video_note'],
            needsSubLoop: true,
            ok: true,
          },
        ],
      }))
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ error: { code: 'UNAUTHORIZED', message: 'Token expired' } }), { status: 401 }),
      )

    const client = new ZhizhiApiClient({ baseUrl: 'http://127.0.0.1:3080', fetchImpl })
    const plugins = await client.listPlugins('jwt-token')
    expect(plugins).toHaveLength(1)
    expect(plugins[0]).toMatchObject({ pluginId: 'douyin', mode: 'in_process', ok: true })

    await expect(client.listJobs('bad-token')).rejects.toThrow(ZhizhiApiError)
  })
})
