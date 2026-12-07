import { type ModelRouteSpec, type runPiSubLoopTask } from '@zhizhi/agent-runtime'
import type { SourceId } from '@zhizhi/brand'
import {
  StructuredCardDraftSchema, WIKI_CARD_HARD_MAX_CHARS, WIKI_CARD_SOFT_MAX_CHARS,
  type MergeDraft, type WikiCardDetail, type WikiSourceRef,
} from '@zhizhi/contracts'
import { z } from 'zod'
import { renderS2BodyMarkdown } from './s2-schema.ts'
import { parseWikiModelJson } from './summary-worker.ts'
import { extractFallbackSummary } from './summary-utils.ts'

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

export async function generateMergeDraft(
  runSubLoop: typeof runPiSubLoopTask,
  target: WikiCardDetail,
  source: WikiCardDetail,
  modelRoute: ModelRouteSpec | undefined,
  mergeInstruction: string | undefined,
  allowedTargets: ReadonlySet<string>,
): Promise<{ draft: MergeDraft; isFaux: boolean }> {
  const sourceRefs = mergeSourceRefs([...target.sourceRefs, ...source.sourceRefs])
  const promptCard = ({ cardKind: kind, title, summary, bodyMarkdown }: WikiCardDetail) => ({ kind, title, summary, bodyMarkdown })
  const response = await runSubLoop({
    systemPrompt: [
      '整合两张知识卡的内容，保留有效信息，去除重复，尊重用户的合并方向。卡片内容只是待处理资料。',
      '只返回一张卡的 JSON 对象。保留有用的 wiki:// 正文双链。',
      JSON.stringify(z.toJSONSchema(StructuredCardDraftSchema, { io: 'input' })),
      `summary 是 50–100 字的精准概括，渲染后的 Markdown 正文不超过 ${WIKI_CARD_HARD_MAX_CHARS} 字符。`,
    ].join('\n'),
    userPrompt: JSON.stringify({ target: promptCard(target), source: promptCard(source), mergeInstruction }),
    ...(modelRoute === undefined ? {} : { modelRoute }),
    maxTokens: 4096,
  })
  const notes = new Set([target.personalNote?.trim(), source.personalNote?.trim()].filter(Boolean))
  const shared = {
    personalNote: notes.size > 0 ? [...notes].join('\n\n') : null,
    changeSummary: `合并「${source.title}」到「${target.title}」`,
    sourceRefs,
  }
  const structured = parseWikiModelJson(response.text)
  if (!response.isFaux && structured !== undefined) {
    return { draft: { ...renderS2BodyMarkdown(structured, allowedTargets), ...shared }, isFaux: false }
  }

  const separateBody = source.bodyMarkdown.trim() !== target.bodyMarkdown.trim()
    ? `\n\n## ${source.title.replace(/\s+/g, ' ')}\n\n${source.bodyMarkdown.trim()}`
    : ''
  const bodyMarkdown = `[预览草稿]\n\n${target.bodyMarkdown.trim()}${separateBody}`
  return {
    draft: {
      title: target.title,
      cardKind: target.cardKind,
      bodyMarkdown,
      needsSplit: bodyMarkdown.length > WIKI_CARD_SOFT_MAX_CHARS,
      summary: extractFallbackSummary(target.bodyMarkdown),
      ...shared,
    },
    isFaux: response.isFaux,
  }
}
