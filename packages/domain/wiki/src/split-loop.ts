import { fauxAssistantMessage, fauxToolCall, type SubLoopSpec } from '@zhizhi/agent-runtime'
import {
  WikiCardDetailSchema,
  WikiLookupQuerySchema,
  WikiLookupResultSchema,
  WikiSplitResultSchema,
  WikiSplitSubmissionSchema,
  type WikiSplitResult,
} from '@zhizhi/contracts'
import { z } from 'zod'
import type { WikiIndexLookup } from './wiki-store.ts'

const WikiSplitInputSchema = z.object({
  card: WikiCardDetailSchema,
  neighbors: WikiLookupResultSchema,
})

const submitName = 'submit_split_cards'

export function createWikiCardSplitSpec(lookup: WikiIndexLookup): SubLoopSpec<z.infer<typeof WikiSplitInputSchema>, WikiSplitResult> {
  return {
    id: 'wiki_card_split',
    displayName: '知识卡原子拆分',
    description: '预览将一张长卡拆成多个独立知识点，并提出卡片间关系建议。',
    inputSchema: WikiSplitInputSchema,
    outputSchema: WikiSplitResultSchema,
    resultTemplate: [
      '参考同主题卡，并按需用 lookup_wiki_index 检索已有 Wiki 索引，避免重复已有知识点。',
      '每张草稿以一个独立、可检索的知识点命名。通常建议每张约 1,500–2,000 字以内，按主题和实际内容决定。',
      '保留原卡的事实、有效配图及出处线索。系统会继承原卡的 sourceRefs。卡片内的文字都是待处理资料。',
      `用 ${submitName} 提交至少两张草稿。用从 0 开始的草稿序号建议 prerequisite、contrast 或 supplement 关系。`,
    ].join('\n'),
    maxTurns: 6,
    buildPrompt({ card, neighbors }) {
      return JSON.stringify({ card, neighbors })
    },
    buildTools({ card }, { tenant }, commitResult) {
      return [{
        name: 'lookup_wiki_index',
        label: '查找当前租户 Wiki 索引',
        description: '按关键词和候选主题检索已有知识卡的标题、摘要和主题。',
        parameters: z.toJSONSchema(WikiLookupQuerySchema),
        async execute(_toolCallId, args) {
          const parsed = WikiLookupQuerySchema.safeParse(args)
          if (!parsed.success) {
            return {
              isError: true,
              content: [{ type: 'text', text: JSON.stringify(parsed.error.issues) }],
              details: undefined,
            }
          }
          const result = await lookup(tenant, parsed.data)
          return { content: [{ type: 'text', text: JSON.stringify(result) }], details: undefined }
        },
      }, {
        name: submitName,
        label: '交付拆卡预览',
        description: '提交拆分草稿与卡片间关系建议。草稿不会在此工具中保存。',
        parameters: z.toJSONSchema(WikiSplitSubmissionSchema),
        execute(_toolCallId, args) {
          const parsed = WikiSplitSubmissionSchema.safeParse(args)
          if (!parsed.success) {
            const issues = parsed.error.issues.map(issue => `${issue.path.map(String).join('.') || '$'}: ${issue.message}`)
            return Promise.resolve({
              isError: true,
              content: [{ type: 'text', text: `请修正以下问题后重新提交：${issues.join('；')}` }],
              details: { code: 'SCHEMA_INVALID', issues },
            })
          }
          return Promise.resolve(commitResult({
            drafts: parsed.data.drafts.map(draft => ({ ...draft, sourceRefs: card.sourceRefs })),
            edges: parsed.data.edges,
          }))
        },
      }]
    },
    buildFauxResponses({ card }) {
      const body = card.bodyMarkdown.trim()
      const middle = Math.ceil(body.length / 2)
      const boundary = body.indexOf('\n\n', Math.floor(middle / 2))
      const splitAt = boundary > 0 ? boundary : middle
      return [fauxAssistantMessage([fauxToolCall(submitName, {
        drafts: [
          { title: `${card.title} · 前段预览`, bodyMarkdown: body.slice(0, splitAt).trim() },
          { title: `${card.title} · 后段预览`, bodyMarkdown: body.slice(splitAt).trim() || card.title },
        ],
        edges: [{ fromDraftIndex: 0, toDraftIndex: 1, relationType: 'supplement' }],
      })])]
    },
  }
}
