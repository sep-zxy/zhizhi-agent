import { describe, expect, it, vi } from 'vitest'
import { buildTopicTree, cardTopicChanges, ZhizhiApiClient } from '@zhizhi/client-core'
import { WikiCardIdSchema, WikiTopicSchema, WikiTopicSuggestionSchema } from '@zhizhi/contracts'

const createdAt = '2026-12-19T00:00:00.000Z'
function topic(id: string, title: string, parentTopicId: string | null = null) {
  return WikiTopicSchema.parse({ id, title, parentTopicId, createdAt, guideMarkdown: '导读', cardCount: 0 })
}

const root = topic('root', '产品经理')
const child = topic('child', '需求分析', root.id)
const leaf = topic('leaf', '用户访谈', child.id)
const sibling = topic('sibling', '竞品分析', root.id)
const tree = buildTopicTree([child, leaf, root, sibling])

describe('主题目录与人工选择', () => {
  it('先去重再计数，汇总后代而不修改卡片上的真实归属', () => {
    const card = { id: WikiCardIdSchema.parse('card'), topicIds: [leaf.id, sibling.id] }
    const loose = { id: WikiCardIdSchema.parse('loose'), topicIds: [] }
    const { all, groups } = tree.groupCards([card, loose, card])
    expect(all).toEqual([card, loose])
    for (const id of [root.id, child.id, leaf.id, sibling.id]) expect(groups.get(id)).toEqual([card])
    expect(groups.get('none')).toEqual([loose])
    expect(card.topicIds).toEqual([leaf.id, sibling.id])
    expect(tree.paths.get(leaf.id)).toBe('产品经理 / 需求分析 / 用户访谈')
  })

  it('移动时保留完整子树，排除自身、后代与会超出三级的上级主题', () => {
    expect(tree.canParent(leaf.id)).toBe(false)
    expect(tree.canParent(child.id)).toBe(true)
    expect(tree.canParent(child.id, child.id)).toBe(false)
    expect(tree.canParent(leaf.id, root.id)).toBe(false)
    expect(tree.canParent(sibling.id, child.id)).toBe(false)
    expect(tree.canParent(sibling.id, leaf.id)).toBe(true)
  })

  it('忽略顺序，只发送用户明确增删的主题', () => {
    expect(cardTopicChanges([root.id, child.id], [child.id, root.id])).toEqual({})
    expect(cardTopicChanges([root.id, child.id], [child.id, leaf.id]))
      .toEqual({ addTopicIds: [leaf.id], removeTopicIds: [root.id] })
  })
})

describe('主题整理 API', () => {
  it('只改主题名时，保留后台更新的导读和上级', async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ topic: root }))
    const api = new ZhizhiApiClient({ fetchImpl })
    await api.saveWikiTopic('token', { title: '产品设计' }, root.id)
    expect(fetchImpl).toHaveBeenCalledWith('/api/v1/wiki/topics/root', expect.objectContaining({
      method: 'PATCH', body: JSON.stringify({ title: '产品设计' }),
    }))
  })

  it('刷新只查最近进度，点击后按批次查询，接受或忽略建议都携带预览版本', async () => {
    const suggestion = WikiTopicSuggestionSchema.parse({
      id: 's/1', revision: 'r1', kind: 'rename', topicId: root.id, title: root.title, targetTitle: '产品设计',
      reason: '知识范围更清晰', impact: '仅更新名称', currentGuide: '导读', proposedGuide: '导读',
    })
    const response = {
      id: 'run/1', status: 'partial', processed: 40, remaining: 43, assigned: 16, created: 1, guides: 2,
      tokens: 1024, message: '下次继续', suggestions: [suggestion],
      assignments: [{ cardId: 'crd_1', cardTitle: '产品经理如何使用 AI', topicId: root.id, topicTitle: root.title }],
    }
    const fetchImpl = vi.fn<typeof fetch>().mockImplementation(async () => Response.json(response))
    const api = new ZhizhiApiClient({ fetchImpl })
    const latest = await api.getWikiTopicRun('token')
    expect(latest).toEqual(response)
    const started = await api.startWikiTopicRun('token')
    if (!started.id) throw new Error('缺少整理批次')
    await api.getWikiTopicRun('token', started.id)
    expect(fetchImpl.mock.calls.slice(0, 3).map(([url, init]) => [url, init?.method])).toEqual([
      ['/api/v1/wiki/topic-runs/latest', 'GET'], ['/api/v1/wiki/topic-runs', 'POST'], ['/api/v1/wiki/topic-runs/run%2F1', 'GET'],
    ])
    for (const action of ['accept', 'ignore'] as const) {
      await api.decideWikiTopicSuggestion('token', suggestion.id, { action, revision: suggestion.revision })
      expect(fetchImpl).toHaveBeenLastCalledWith('/api/v1/wiki/topic-suggestions/s%2F1/decision', expect.objectContaining({
        method: 'POST', body: JSON.stringify({ action, revision: 'r1' }),
      }))
    }
  })

  it('拒绝格式不完整的整理进度', async () => {
    const api = new ZhizhiApiClient({ fetchImpl: async () => Response.json({ id: 'wrong' }) })
    await expect(api.getWikiTopicRun('token')).rejects.toMatchObject({ code: 'SCHEMA_INVALID' })
  })
})
