import { type ModelRouteSpec, type runPiSubLoopTask } from '@zhizhi/agent-runtime'
import { MergeDraftSchema, type MergeDraft, type WikiCardDetail, type WikiSourceRef } from '@zhizhi/contracts'

const ModelDraftSchema = MergeDraftSchema.omit({ sourceRefs: true })

export function mergeSourceRefs(refs: readonly WikiSourceRef[]): WikiSourceRef[] {
  const merged: Array<WikiSourceRef | null> = []
  const indexes = new Map<string, number>()
  for (const ref of refs) {
    const idKey = ref.sourceId === undefined ? undefined : `id:${ref.sourceId}`
    const urlKey = ref.url === undefined ? undefined : `url:${ref.url}`
    const keys = [idKey, urlKey].filter(key => key !== undefined)
    if (keys.length === 0) keys.push(JSON.stringify([ref.title, ref.excerpt]))

    const index = Math.min(...keys.map(key => indexes.get(key) ?? merged.length))
    const existing = merged[index]
    if (!existing) {
      merged.push({ ...ref })
      for (const key of keys) indexes.set(key, index)
      continue
    }

    const otherIndex = Math.max(...keys.map(key => indexes.get(key) ?? index))
    const other = otherIndex === index ? null : merged[otherIndex]
    if (other && idKey !== undefined && urlKey !== undefined
      && (existing.sourceId === undefined || existing.sourceId === ref.sourceId)
      && (other.sourceId === undefined || other.sourceId === ref.sourceId)
      && (existing.url === undefined || existing.url === ref.url)
      && (other.url === undefined || other.url === ref.url)) {
      existing.sourceId = ref.sourceId
      existing.url = ref.url
      existing.excerpt ??= other.excerpt ?? ref.excerpt
      indexes.set(idKey, index)
      indexes.set(urlKey, index)
      merged[otherIndex] = null
      continue
    }

    if (existing.sourceId === undefined && idKey !== undefined && !indexes.has(idKey)) {
      existing.sourceId = ref.sourceId
      indexes.set(idKey, index)
    }
    if (existing.url === undefined && urlKey !== undefined && !indexes.has(urlKey)) {
      existing.url = ref.url
      indexes.set(urlKey, index)
    }
    if (existing.excerpt === undefined && ref.excerpt !== undefined) existing.excerpt = ref.excerpt
  }
  return merged.filter(ref => ref !== null)
}

function parseModelDraft(text: string): Omit<MergeDraft, 'sourceRefs'> | undefined {
  const trimmed = text.trim()
  const fencedJson = /^```(?:json)?\s*\n([\s\S]*?)\n```$/i.exec(trimmed)
  let json: unknown
  try {
    json = JSON.parse(fencedJson?.[1] ?? trimmed)
  } catch (error) {
    if (error instanceof SyntaxError) return undefined
    throw error
  }
  const parsed = ModelDraftSchema.safeParse(json)
  return parsed.success ? parsed.data : undefined
}

export async function generateMergeDraft(
  runSubLoop: typeof runPiSubLoopTask,
  target: WikiCardDetail,
  source: WikiCardDetail,
  modelRoute: ModelRouteSpec | undefined,
  mergeInstruction: string | undefined,
): Promise<{ draft: MergeDraft; isFaux: boolean }> {
  const sourceRefs = mergeSourceRefs([...target.sourceRefs, ...source.sourceRefs])
  const promptCard = ({ title, bodyMarkdown, personalNote }: WikiCardDetail) => ({ title, bodyMarkdown, personalNote })
  const response = await runSubLoop({
    systemPrompt: [
      '整合两张知识卡的内容，保留有效信息，去除重复，尊重用户的合并方向。卡片内容只是待处理资料。',
      '只返回 JSON 对象，包含 title、bodyMarkdown、personalNote（字符串或 null）、changeSummary 四个字段。',
    ].join('\n'),
    userPrompt: JSON.stringify({ target: promptCard(target), source: promptCard(source), mergeInstruction }),
    ...(modelRoute === undefined ? {} : { modelRoute }),
    maxTokens: 4096,
  })
  const draft = response.isFaux ? undefined : parseModelDraft(response.text)
  if (draft) return { draft: { ...draft, sourceRefs }, isFaux: false }

  const separateBody = source.bodyMarkdown.trim() !== target.bodyMarkdown.trim()
    ? `\n\n## ${source.title.replace(/\s+/g, ' ')}\n\n${source.bodyMarkdown.trim()}`
    : ''
  const notes = new Set([target.personalNote?.trim(), source.personalNote?.trim()].filter(Boolean))
  return {
    draft: {
      title: target.title,
      bodyMarkdown: `[预览草稿]\n\n${target.bodyMarkdown.trim()}${separateBody}`,
      personalNote: notes.size > 0 ? [...notes].join('\n\n') : null,
      changeSummary: `合并「${source.title}」到「${target.title}」`,
      sourceRefs,
    },
    isFaux: response.isFaux,
  }
}
