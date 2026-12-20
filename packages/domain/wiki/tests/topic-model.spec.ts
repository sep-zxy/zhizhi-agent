import { expect, it, vi } from 'vitest'
import type { runPiSubLoopTask } from '@zhizhi/agent-runtime'
import { mintCardId, mintTopicId } from '@zhizhi/brand'
import { askTopics, reserveTokens, type TopicInput } from '../src/topic-model.ts'

const cardId = mintCardId()
const focus = mintTopicId()
const target = mintTopicId()
const route = { provider: 'relay', modelId: 'organizer', apiKey: 'credential-test-only' }
const input: TopicInput = {
  mode: 'review', focus,
  cards: [{ id: cardId, title: '访谈记录', summary: '问题设计', topicIds: [focus] }],
  topics: [
    { id: focus, title: '产品', guide: '', parentTopicId: null },
    { id: target, title: '产品经理', guide: '', parentTopicId: null },
  ],
}

function answer(value: object, tokensUsed = 135) {
  return vi.fn<typeof runPiSubLoopTask>().mockResolvedValue({
    provider: route.provider, modelId: route.modelId, isFaux: false, tokensUsed, text: JSON.stringify(value),
  })
}

it('沿用资料整理模型、预扣本次输入与最大输出，并识别细分和结构建议', async () => {
  const output = {
    assignments: [{ cardId, create: [{ title: '用户研究', parentTopicId: focus, guide: '从访谈开始。' }] }],
    guide: '从访谈了解需求。', suggestions: [{ kind: 'merge', targetId: target, reason: '范围重叠。' }],
  }
  const run = answer(output)
  expect(await askTopics(run, route, input)).toMatchObject({ output, tokens: 135 })
  const request = run.mock.calls[0]?.[0]
  expect(request?.modelRoute).toEqual(route)
  expect(request?.userPrompt).toBe(JSON.stringify(input))
  expect(request?.userPrompt).not.toContain(route.apiKey)
  expect(reserveTokens(input)).toBeGreaterThan((request?.maxTokens ?? 0) + Buffer.byteLength(JSON.stringify(input)))
  const result = await askTopics(answer({ assignments: [] }, 0), route, input)
  expect(result.tokens).toBe(reserveTokens(input))
})

it('拒绝跨批次编号、匹配时移除已有归属和无目标的合并建议', async () => {
  for (const invalid of [
    {},
    { assignments: [{ cardId: mintCardId(), add: [focus] }] },
    { assignments: [{ cardId, add: [mintTopicId()] }] },
    { assignments: [{ cardId, create: [{ title: '新主题', guide: '范围', parentTopicId: mintTopicId() }] }] },
    { assignments: [], suggestions: [{ kind: 'merge', reason: '近义' }] },
  ]) {
    await expect(askTopics(answer(invalid), route, input)).rejects.toMatchObject({ code: 'LLM_PROVIDER_ERROR' })
  }
  const match = { ...input, mode: 'match' as const, focus: target }
  await expect(askTopics(answer({ assignments: [{ cardId, remove: [focus] }] }), route, match)).rejects.toThrow()
  const ok = await askTopics(answer({ assignments: [{ cardId, add: [target] }] }), route, match)
  expect(ok.output.assignments).toEqual([{ cardId, add: [target], remove: [], create: [] }])
})
