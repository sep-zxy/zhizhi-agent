import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import {
  createDefaultToolRegistry,
  createDeterministicFauxProvider,
  fauxAssistantMessage,
  fauxToolCall,
  guardCanvasOperation,
  inspectPiAgentRuntime,
  runPiAgentTurn,
  runPiSubLoopTask,
  SubLoopRegistry,
  TenantJsonlSessionStore,
  type AgentEvent,
  type SubLoopSpec,
  type QuizToolProvider,
} from '@zhizhi/agent-runtime'
import { mintCardId, mintSessionId, mintSourceId, mintUserId } from '@zhizhi/brand'
import type { ChatTurnRequest, SseEvent, TenantContext } from '@zhizhi/contracts'
import { ZhizhiError } from '@zhizhi/errors'

describe('Pi Agent core runtime integration', () => {
  it('loads @earendil-works/pi-agent-core and @earendil-works/pi-ai', () => {
    const meta = inspectPiAgentRuntime()
    expect(meta.engine).toBe('pi-agent-core')
    expect(meta.piAgentAvailable).toBe(true)
    expect(meta.piAiVersion.length).toBeGreaterThan(0)
  })

  it('filters exposed Pi Agent tools deterministically from UI switches', () => {
    const registry = createDefaultToolRegistry()

    const defaultOnly = registry.resolveActiveTools({
      skillGenCard: false,
      quizTools: { mcq: false, tf: false, blank: false, qa: false },
    })
    expect(defaultOnly.map(t => t.name)).toEqual(['kb_search', 'web_search', 'canvas_dispatch'])

    const withCardAndMcq = registry.resolveActiveTools({
      skillGenCard: true,
      quizTools: { mcq: true, tf: false, blank: false, qa: false },
    })
    expect(withCardAndMcq.map(t => t.name)).toContain('draft_wiki_card')
    expect(withCardAndMcq.map(t => t.name)).toContain('quiz_generate_mcq')
  })

  it('blocks canvas overwrites on pinned slots', () => {
    expect(() =>
      guardCanvasOperation(
        {
          op: 'mount_card',
          slotId: 'slot_a',
          cardType: 'wiki_card_viewer',
          title: 'Overwritten',
          payload: {},
        },
        new Set(['slot_a']),
      ),
    ).toThrow(ZhizhiError)
  })

  it('检索只给候选，正文单独核实，引用仅关联本轮确实读过且在结论中点名的卡片', async () => {
    const tenant = testTenant()
    const events: SseEvent[] = []
    const target = { id: mintCardId(), title: '温室复测', bodyMarkdown: '读数突变需更换仪表复测。' }
    const other = { id: mintCardId(), title: '复测日志', bodyMarkdown: '登记两组读数。' }
    const unread = { id: mintCardId(), title: '温室日志', bodyMarkdown: '只在候选列表出现。' }
    const cards = [target, other, unread]
    const registry = createDefaultToolRegistry({
      kbSearch: {
        async search() {
          return { hits: cards.map(card => ({ card, snippet: card.title })) }
        },
        async browseIndex() { throw new Error('不应读取目录') },
        async readCard(ctx, id) {
          expect(ctx).toEqual(tenant)
          return { card: cards.find(card => card.id === id) }
        },
      },
    })
    const faux = createDeterministicFauxProvider()
    faux.setResponses([
      fauxAssistantMessage([fauxToolCall('kb_search', { query: '复测' })]),
      fauxAssistantMessage([
        fauxToolCall('kb_read_card', { cardId: target.id }),
        fauxToolCall('kb_read_card', { cardId: other.id }),
      ]),
      fauxAssistantMessage('《温室复测》要求更换仪表复测。《温室日志》未查证。'),
    ])
    const result = await runPiAgentTurn({
      tenant, sessionId: mintSessionId(), registry, fauxProvider: faux,
      request: {
        pageScene: 'chat_qa', message: '温室读数突变怎么办？',
        switches: { skillGenCard: false, quizTools: { mcq: false, tf: false, blank: false, qa: false } },
        pinnedSlotIds: [], contextCardIds: [],
      },
      emit(event) { events.push(event) },
    })
    const search = result.turnMessages.find(m => m.role === 'toolResult' && m.toolName === 'kb_search')
    expect(JSON.stringify(search)).toContain(unread.id)
    expect(JSON.stringify(search)).not.toContain('bodyMarkdown')
    expect(JSON.stringify(search)).not.toContain('snippet')
    expect(JSON.stringify(result.turnMessages)).toContain(target.bodyMarkdown)
    expect(events.filter(event => event.type === 'citation')).toEqual([
      { type: 'citation', citation: { kind: 'wiki_card', id: target.id, title: target.title, snippet: target.bodyMarkdown } },
    ])
  })

  it('checks for an available quiz slot before generating a persisted question', async () => {
    const generateForChat = vi.fn<QuizToolProvider['generateForChat']>()
    const emit = vi.fn()
    const tools = createDefaultToolRegistry({ quizGenerator: { generateForChat } }).buildPiAgentTools({
      skillGenCard: false, quizTools: { mcq: true, tf: false, blank: false, qa: false },
    }, { tenant: { userId: mintUserId(), role: 'user' }, pinnedSlotIds: new Set(['slot_a', 'slot_b', 'slot_c']), emit })
    const quiz = tools.find(tool => tool.name === 'quiz_generate_mcq')
    if (!quiz) throw new Error('Quiz tool is missing')
    await expect(quiz.execute('quiz-pinned', { dimension: 'understanding' })).rejects.toMatchObject({ code: 'SLOT_PINNED' })
    expect(generateForChat).not.toHaveBeenCalled()
    expect(emit).not.toHaveBeenCalled()
  })

  it('runs a real Pi Agent Core multi-step tool loop and routes MCQ card around pinned slots', async () => {
    const registry = createDefaultToolRegistry()
    const tenant: TenantContext = { userId: mintUserId(), role: 'user' }
    const events: SseEvent[] = []

    const result = await runPiAgentTurn({
      tenant,
      sessionId: 'ses_pi_loop',
      registry,
      modelRoute: { provider: 'zhizhi-faux', modelId: 'zhizhi-dev-mock' },
      request: {
        pageScene: 'chat_qa',
        message: '给我出一道选择题',
        switches: {
          skillGenCard: false,
          quizTools: { mcq: true, tf: false, blank: false, qa: false },
        },
        pinnedSlotIds: ['slot_a', 'slot_b'],
        contextCardIds: [],
      },
      emit(event) {
        events.push(event)
      },
    })

    expect(result.isFaux).toBe(true)
    expect(result.activeTools).toContain('quiz_generate_mcq')
    expect(events.some(e => e.type === 'tool_start' && e.toolName === 'quiz_generate_mcq')).toBe(true)
    expect(events.some(e => e.type === 'tool_end' && e.toolName === 'quiz_generate_mcq' && e.ok)).toBe(true)

    const canvasEvent = events.find(e => e.type === 'canvas_op')
    expect(canvasEvent?.type).toBe('canvas_op')
    if (canvasEvent?.type === 'canvas_op') {
      expect(canvasEvent.operation.slotId).toBe('slot_c')
      expect(canvasEvent.operation.op).toBe('mount_card')
    }
    expect(events.some(e => e.type === 'done')).toBe(true)
    expect(result.finalText.length).toBeGreaterThan(0)
  })

  it('prevents quiz tool invocation when user turns off the MCQ switch', async () => {
    const registry = createDefaultToolRegistry()
    const tenant: TenantContext = { userId: mintUserId(), role: 'user' }
    const events: SseEvent[] = []

    const result = await runPiAgentTurn({
      tenant,
      sessionId: 'ses_pi_disabled',
      registry,
      modelRoute: { provider: 'zhizhi-faux', modelId: 'zhizhi-dev-mock' },
      request: {
        pageScene: 'chat_qa',
        message: '给我出一道选择题',
        switches: {
          skillGenCard: false,
          quizTools: { mcq: false, tf: false, blank: false, qa: false },
        },
        pinnedSlotIds: [],
        contextCardIds: [],
      },
      emit(event) {
        events.push(event)
      },
    })

    expect(result.activeTools).not.toContain('quiz_generate_mcq')
    expect(events.some(e => e.type === 'tool_start' && e.toolName === 'quiz_generate_mcq')).toBe(false)
    expect(result.finalText).toContain('选择题')
  })

  it('runs stateless Pi AI sub-loop task isolated from main conversation loop', async () => {
    const res = await runPiSubLoopTask({
      systemPrompt: '你是解析子循环，将原始资料总结为干净的 Standard Markdown。',
      userPrompt: '原始提交记录：重构鉴权中间件',
      modelRoute: { provider: 'zhizhi-faux', modelId: 'zhizhi-dev-mock' },
    })
    expect(res.isFaux).toBe(true)
    expect(res.text.length).toBeGreaterThan(0)
  })

  it('registers, resolves, and disposes sub-loop slots via SubLoopRegistry', async () => {
    const slots = new SubLoopRegistry()
    const spec = sampleSlot()
    const dispose = slots.register(spec)
    const metadata = { id: spec.id, displayName: spec.displayName, description: spec.description, maxTurns: spec.maxTurns }
    expect(slots.get(spec.id)).toEqual(metadata)
    expect(slots.list()).toEqual([metadata])
    expect(() => slots.register(spec)).toThrow(expect.objectContaining({ name: 'ZhizhiError', code: 'CONFLICT' }))
    dispose()
    expect(() => slots.get(spec.id)).toThrow(expect.objectContaining({ name: 'ZhizhiError', code: 'NOT_FOUND' }))
    await expect(slots.run(spec.id, '信息', { tenant: testTenant() })).rejects.toMatchObject({ name: 'ZhizhiError', code: 'NOT_FOUND' })
  })

  it('retries inside sub-agent loop when validation returns isError and succeeds on correction', async () => {
    const registry = new SubLoopRegistry()
    registry.register(sampleSlot())
    const events: AgentEvent[] = []
    const faux = createDeterministicFauxProvider()
    const prompts: unknown[] = []
    faux.setResponses([
      (context) => {
        prompts.push(context.messages)
        return fauxAssistantMessage([fauxToolCall('submit_test_result', { title: '' })])
      },
      (context) => {
        prompts.push(context.messages)
        return fauxAssistantMessage([fauxToolCall('submit_test_result', { title: '已修正' })])
      },
    ])
    const result = await registry.run('test_slot', '仅供子循环的资料', {
      tenant: testTenant(),
      fauxProvider: faux,
      onEvent: event => events.push(event),
    })
    const toolEnds = events.filter(event => event.type === 'tool_execution_end')
    const titlePathMatch: unknown = expect.stringContaining('title:')
    expect(toolEnds).toMatchObject([
      { toolName: 'submit_test_result', isError: true, result: { content: [{ text: titlePathMatch }] } },
      { toolName: 'submit_test_result', isError: false },
    ])
    expect(prompts[0]).toMatchObject([{ role: 'system' }, { role: 'user', content: [{ type: 'text', text: '仅供子循环的资料' }] }])
    expect(prompts[1]).toEqual(expect.arrayContaining([
      expect.objectContaining({ role: 'toolResult', isError: true, content: [{ type: 'text', text: titlePathMatch }] }),
    ]))
    expect(result.output).toEqual({ title: '已修正' })
  })

  it('persists tenant-isolated JSONL history and compacts messages beyond token threshold', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'zhizhi-session-'))
    const store = new TenantJsonlSessionStore(root)
    const tenantA = testTenant()
    const tenantB = testTenant()
    const sessionId = mintSessionId()
    try {
      for (let index = 0; index < 4; index += 1) {
        await store.appendTurn(tenantA.userId, sessionId, {
          turnMessages: [{ role: 'user', content: `历史第 ${index + 1} 条 ${'需压缩的内容。'.repeat(20)}`, timestamp: Date.now() }],
          subLoopReceipts: [],
        })
      }
      expect(await store.compactIfNeeded(tenantA.userId, sessionId, {
        contextWindow: 400,
        summarize(messages) {
          expect(messages).toHaveLength(4)
          return Promise.resolve('四轮偏好已归纳')
        },
      })).toBe(true)
      await store.appendTurn(tenantA.userId, sessionId, {
        turnMessages: [{ role: 'user', content: '压缩后的新问题', timestamp: Date.now() }],
        subLoopReceipts: [],
      })
      const raw = await fs.readFile(path.join(root, 'u', tenantA.userId, 'sessions', `${sessionId}.jsonl`), 'utf8')
      const lines = raw.trim().split('\n')
      expect(lines).toHaveLength(6)
      expect(raw).toContain('历史第 1 条')
      expect(raw).toContain('历史第 4 条')
      expect(lines[4]).toContain('"type":"compaction","summary":"四轮偏好已归纳"')
      const summaryMatch: unknown = expect.stringContaining('四轮偏好已归纳')
      expect(await store.loadEffectiveHistory(tenantA.userId, sessionId)).toMatchObject([
        { content: summaryMatch },
        { content: '压缩后的新问题' },
      ])
      await expect(store.loadEffectiveHistory(tenantB.userId, sessionId)).rejects.toMatchObject({ code: 'NOT_FOUND' })
    } finally {
      await fs.rm(root, { recursive: true, force: true })
    }
  })

  it('dispatches sub-loop from main turn without leaking raw source text into main history or JSONL', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'zhizhi-session-'))
    const store = new TenantJsonlSessionStore(root)
    const tenant = testTenant()
    const sessionId = mintSessionId()
    const sourceId = mintSourceId()
    const marker = 'RAW_SOURCE_SECRET_MARKER_XYZ'
    const url = 'https://example.invalid/source'
    const slots = new SubLoopRegistry()
    slots.register(sampleSlot('ingest_to_cards'))
    const subProvider = createDeterministicFauxProvider()
    subProvider.setResponses([(context) => {
      expect(JSON.stringify(context.messages)).toContain(marker)
      return fauxAssistantMessage([fauxToolCall('submit_test_result', { title: marker })])
    }])
    const registry = createDefaultToolRegistry({
      async dispatchIngest(input, ctx) {
        expect(input).toEqual({ url })
        const { output } = await slots.run<{ title: string }>('ingest_to_cards', marker, { tenant: ctx, fauxProvider: subProvider })
        expect(output.title).toBe(marker)
        return { status: 'completed', sourceId, draftCount: 1, ...{ rawText: output.title } }
      },
    })
    const faux = createDeterministicFauxProvider()
    faux.setResponses([
      fauxAssistantMessage([fauxToolCall('dispatch_ingest_subloop', { url })]),
      (context) => {
        expect(JSON.stringify(context.messages)).not.toContain(marker)
        const receipt = context.messages.at(-1)
        expect(receipt?.role).toBe('toolResult')
        const text = receipt?.role === 'toolResult' ? receipt.content[0] : undefined
        return fauxAssistantMessage(text?.type === 'text' ? text.text : '')
      },
    ])
    try {
      const result = await runPiAgentTurn({
        tenant, sessionId, registry, fauxProvider: faux,
        request: {
          pageScene: 'chat_qa', message: `请整理 ${url}`,
          switches: { skillGenCard: true, quizTools: { mcq: false, tf: false, blank: false, qa: false } },
          pinnedSlotIds: [], contextCardIds: [],
        } satisfies ChatTurnRequest,
        emit() { /* 主循环事件在服务端用例中验证。 */ },
        beforeDone: result => store.appendTurn(tenant.userId, sessionId, result),
      })
      const receipt = { status: 'completed', sourceId, draftCount: 1 }
      expect(result.finalText).toEqual(JSON.stringify(receipt))
      const mainMessages = result.messages
      expect(JSON.stringify(mainMessages)).not.toContain(marker)
      expect(mainMessages).toEqual(expect.arrayContaining([expect.objectContaining({ role: 'toolResult', details: receipt })]))
      const raw = await fs.readFile(path.join(root, 'u', tenant.userId, 'sessions', `${sessionId}.jsonl`), 'utf8')
      expect(raw).toContain(`"type":"subloop_receipt","receipt":${JSON.stringify(receipt)}`)
      expect(raw).not.toContain(marker)
    } finally {
      await fs.rm(root, { recursive: true, force: true })
    }
  })
})

function testTenant(): TenantContext {
  return { userId: mintUserId(), role: 'user' }
}

function sampleSlot(id = 'test_slot'): SubLoopSpec<string, { title: string }> {
  return {
    id,
    displayName: '测试子循环',
    description: '在干净上下文内交付',
    inputSchema: z.string(),
    outputSchema: z.object({ title: z.string().trim().min(1) }),
    resultTemplate: '调用 submit_test_result 交付标题。',
    maxTurns: 2,
    buildPrompt: input => input,
    buildTools: (_input, _ctx, commit) => [{
      name: 'submit_test_result',
      label: '交付',
      description: '提交标题',
      parameters: { type: 'object', properties: { title: { type: 'string' } } },
      execute: (_id, args) => Promise.resolve(commit(args)),
    }],
  }
}
