import { describe, expect, it, vi } from 'vitest'
import {
  applyCanvasOperation,
  collectPinnedSlotIds,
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

describe('Git collector workbench HTTP', () => {
  const createdAt = '2026-12-01T00:00:00.000Z'
  const pat = {
    id: 'pat_0000000000000000001',
    name: 'Local collector',
    scope: 'git:ingest',
    createdAt,
    expiresAt: '2026-12-31T00:00:00.000Z',
    revokedAt: null,
  }
  const jwtHeaders = { Authorization: 'Bearer web-session' }
  const jsonHeaders = { ...jwtHeaders, 'Content-Type': 'application/json' }

  it('uses the JWT for PAT list, creation, and empty-body revocation', async () => {
    const token = `zzpat_${'A'.repeat(43)}`
    const fetchImpl = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ pats: [{ ...pat, token }] }))
      .mockResolvedValueOnce(Response.json({ pat, token }, { status: 201 }))
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
    const client = new ZhizhiApiClient({ fetchImpl })
    const { signal } = new AbortController()

    // The list must contain metadata only, even if extra fields appear on the wire.
    await expect(client.listGitCollectorPats('web-session', signal)).resolves.toEqual([pat])
    const created = await client.createGitCollectorPat('web-session', { name: ' Local collector ' }, signal)
    expect(created).toEqual({ pat, token })
    await expect(client.revokeGitCollectorPat('web-session', created.pat.id, signal)).resolves.toBeUndefined()

    expect(fetchImpl).toHaveBeenNthCalledWith(1, '/api/v1/pats', {
      method: 'GET', headers: jwtHeaders, cache: 'no-store', signal,
    })
    expect(fetchImpl).toHaveBeenNthCalledWith(2, '/api/v1/pats', {
      method: 'POST', headers: jsonHeaders, cache: 'no-store', signal,
      body: JSON.stringify({ name: pat.name, expiresInDays: 30 }),
    })
    expect(fetchImpl).toHaveBeenNthCalledWith(3, `/api/v1/pats/${pat.id}`, {
      method: 'DELETE', headers: jwtHeaders, cache: 'no-store', signal,
    })
  })

  it('creates a separately scoped local upload token', async () => {
    const textPat = { ...pat, id: 'pat_0000000000000000002', name: 'Drag upload', scope: 'text:ingest' }
    const token = `zzpat_${'B'.repeat(43)}`
    const fetchImpl = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ pat: textPat, token }, { status: 201 }))
    const client = new ZhizhiApiClient({ fetchImpl })

    const created = await client.createGitCollectorPat('web-session', { name: 'Drag upload', scope: 'text:ingest' })
    expect(created).toEqual({ pat: textPat, token })
    expect(fetchImpl).toHaveBeenCalledWith('/api/v1/pats', {
      method: 'POST',
      headers: jsonHeaders,
      cache: 'no-store',
      body: JSON.stringify({ name: 'Drag upload', expiresInDays: 30, scope: 'text:ingest' }),
    })
  })

  it('validates PAT settings before sending and propagates HTTP errors', async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json({
      error: { code: 'UNAUTHORIZED', message: 'Session expired' },
    }, { status: 401 }))
    const client = new ZhizhiApiClient({ fetchImpl })

    await expect(client.createGitCollectorPat('web-session', { name: pat.name, expiresInDays: 91 }))
      .rejects.toMatchObject({ code: 'VALIDATION_FAILED' })
    expect(fetchImpl).not.toHaveBeenCalled()
    await expect(client.listGitCollectorPats('web-session')).rejects.toMatchObject({ code: 'UNAUTHORIZED', status: 401 })
  })

  it('saves edited Wiki content with a reference to the original Git source', async () => {
    const sourceRefs = [{ sourceId: 'src_git_1', title: 'Architecture summary' }]
    const bodyMarkdown = '## Revised architecture notes\n\n- Decision'
    const card = {
      id: 'crd_git_1',
      cardKind: 'concept',
      title: 'My architecture card',
      summary: '',
      needsSplit: false,
      bodyMarkdown,
      sourceRefs,
      currentVersionNo: 1,
      masteryLevel: 0,
      topicIds: [],
      questionCount: 0,
      wrongBookCount: 0,
      personalNote: null,
      relations: {
        prerequisites: [],
        followups: [],
        appliesTo: [],
        appliedBy: [],
        contrasts: [],
        supplements: [],
      },
      createdAt,
      updatedAt: createdAt,
    }
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json({ card }, { status: 201 }))
    const client = new ZhizhiApiClient({ fetchImpl })

    await expect(client.createWikiCard('web-session', { title: ` ${card.title} `, bodyMarkdown, sourceRefs }))
      .resolves.toEqual(card)
    expect(fetchImpl).toHaveBeenCalledExactlyOnceWith('/api/v1/wiki/cards', {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({ title: card.title, bodyMarkdown, sourceRefs }),
    })
  })

  it('does not post a Wiki card containing an invalid source ID', async () => {
    const fetchImpl = vi.fn<typeof fetch>()
    const client = new ZhizhiApiClient({ fetchImpl })
    await expect(client.createWikiCard('web-session', {
      title: 'Draft',
      bodyMarkdown: '# Draft',
      sourceRefs: [{ sourceId: '  ', title: 'Architecture summary' }],
    })).rejects.toMatchObject({ code: 'VALIDATION_FAILED' })
    expect(fetchImpl).not.toHaveBeenCalled()
  })
})
