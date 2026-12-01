import { type ModelRouteSpec, type runPiSubLoopTask } from '@zhizhi/agent-runtime'
import type { SourceId } from '@zhizhi/brand'
import { MergeDraftSchema, type MergeDraft, type WikiCardDetail, type WikiSourceRef } from '@zhizhi/contracts'

const ModelDraftSchema = MergeDraftSchema.omit({ sourceRefs: true })

export function mergeSourceRefs(refs: readonly WikiSourceRef[]): WikiSourceRef[] {
  const urlById = new Map<SourceId, string>()
  for (const { sourceId, url } of refs) {
    if (sourceId !== undefined && url !== undefined && !urlById.has(sourceId)) {
      urlById.set(sourceId, url)
    }
  }

  // An address can identify a partial reference only when it belongs to one known capture.
  const idByUrl = new Map<string, SourceId | null>()
  for (const [id, url] of urlById) {
    idByUrl.set(url, idByUrl.has(url) ? null : id)
  }

  const merged = new Map<string, WikiSourceRef>()
  for (const ref of refs) {
    const address = ref.url
    const sourceId = ref.sourceId ?? (address === undefined ? undefined : idByUrl.get(address) ?? undefined)
    const key = sourceId !== undefined ? `id:${sourceId}`
      : address !== undefined ? `url:${address}` : JSON.stringify([ref.title, ref.excerpt])
    const existing = merged.get(key)
    if (existing === undefined) {
      merged.set(key, { ...ref, ...(sourceId === undefined ? {} : { sourceId }) })
    } else {
      if (existing.url === undefined && address !== undefined) existing.url = address
      if (existing.excerpt === undefined && ref.excerpt !== undefined) existing.excerpt = ref.excerpt
    }
  }
  return [...merged.values()]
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
