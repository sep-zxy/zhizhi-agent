import { z } from 'zod'
import type { CardId, TopicId, UserId } from '@zhizhi/brand'
import { WikiTopicIdSchema, type WikiCardKind } from '@zhizhi/contracts'
import { ZhizhiError } from '@zhizhi/errors'
import { markdownTitle, parseWikiMarkdown, sectionMarker, serializeWikiMarkdown, splitWikiSection, wikiSlug } from './md-codec.ts'

const topicCardGroups: readonly (readonly [WikiCardKind, string])[] = [
  ['entity', '实体卡'],
  ['concept', '概念卡'],
  ['playbook', '操作卡'],
]

interface TopicCardItem {
  readonly id: CardId
  readonly title: string
  readonly summary: string
  readonly cardKind: WikiCardKind
}

interface TopicMarkdownInput {
  readonly id: TopicId
  readonly title: string
  readonly parentTopicId: TopicId | null
  readonly updatedAt: Date | string
  readonly guideMarkdown: string
  readonly cards: readonly TopicCardItem[]
}

const TopicHeaderSchema = z.object({
  id: WikiTopicIdSchema,
  kind: z.literal('topic'),
  title: z.string(),
  parent_topic: WikiTopicIdSchema.nullable(),
  updated_at: z.iso.datetime(),
  directory_marker: z.string().min(1),
})

export function buildTopicFilePath(userId: UserId, title: string, topicId: TopicId): string {
  return `u/${userId}/wiki/topics/${wikiSlug(title, 'topic')}-${topicId}.md`
}

function topicDirectory(cards: readonly TopicCardItem[]): string {
  return topicCardGroups.flatMap(([kind, heading]) => {
    const group = cards.filter(card => card.cardKind === kind)
    if (group.length === 0) return []
    return [
      `### ${heading}`,
      ...group.map(({ id, title, summary }) => {
        const label = markdownTitle(title).replace(/[\\[\]]/g, '\\$&')
        return `- [${label}](wiki://${id})${summary ? ` — ${markdownTitle(summary)}` : ''}`
      }),
      '',
    ]
  }).join('\n').trimEnd()
}

export function serializeTopicMarkdown(topic: TopicMarkdownInput): string {
  const marker = sectionMarker('topic-directory', topic.guideMarkdown)
  const directory = topicDirectory(topic.cards)
  return serializeWikiMarkdown({
    id: topic.id,
    kind: 'topic',
    title: topic.title,
    parent_topic: topic.parentTopicId,
    updated_at: typeof topic.updatedAt === 'string' ? topic.updatedAt : topic.updatedAt.toISOString(),
    directory_marker: marker,
  }, `# ${markdownTitle(topic.title)}\n\n## 主题导读\n${topic.guideMarkdown}\n\n${marker}\n## 本主题知识卡目录${directory ? `\n\n${directory}` : ''}`)
}

export function parseTopicMarkdown(markdown: string) {
  const { header, body } = parseWikiMarkdown(markdown, TopicHeaderSchema)
  const { parent_topic: parentTopicId, updated_at: updatedAt, directory_marker: marker, ...metadata } = header
  const guideStart = /^# [^\r\n]*\r?\n\r?\n## 主题导读\r?\n/.exec(body)
  const directory = splitWikiSection(body, marker, '本主题知识卡目录')
  if (!guideStart || !directory || directory.before.length < guideStart[0].length) {
    throw new ZhizhiError({ code: 'SCHEMA_INVALID', message: 'Wiki Markdown topic sections are missing' })
  }
  return { ...metadata, parentTopicId, updatedAt, guideMarkdown: directory.before.slice(guideStart[0].length) }
}

export function extractTopicGuideFromMarkdown(markdown: string): string {
  return parseTopicMarkdown(markdown).guideMarkdown
}
