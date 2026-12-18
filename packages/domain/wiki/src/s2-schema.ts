import { assertNever } from '@zhizhi/brand'
import {
  StructuredCardDraftSchema, WIKI_CARD_HARD_MAX_CHARS, WIKI_CARD_SOFT_MAX_CHARS, type StructuredCardDraft,
} from '@zhizhi/contracts'
import { ZhizhiError } from '@zhizhi/errors'
import { parseWikiInput } from './wiki-validation.ts'

interface Section {
  readonly heading: string
  readonly body: string
}

function anchors(draft: StructuredCardDraft): readonly [Section, Section] {
  switch (draft.kind) {
    case 'entity':
      return [
        { heading: '它是什么', body: draft.whatItIs },
        { heading: '优点与局限', body: draft.prosAndLimits },
      ]
    case 'concept':
      return [
        { heading: '概念定义', body: draft.definition },
        { heading: '适用边界与常见误区', body: draft.boundariesAndPitfalls },
      ]
    case 'playbook':
      return [
        { heading: '适用场景与准备工作', body: draft.whenAndPrereqs },
        { heading: '常见踩坑与排查', body: draft.pitfallsAndTroubleshoot },
      ]
    default:
      return assertNever(draft)
  }
}

function hasContent(body: string): boolean {
  const text = body.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '')
  return text.length > 0
    && !/^(?:待补充|暂无内容|暂无|无内容|无|略|todo|tbd|placeholder|loremipsum|na)+$/.test(text)
}

function filterWikiLinks(markdown: string, allowedWikiTargets: ReadonlySet<string>): string {
  return markdown.replace(/!?\[((?:\\.|[^\]\\\r\n])*)\]\(\s*<?wiki:\/\/([^)\s>]+)>?(?:[ \t]+["'][^"'\r\n]*["'])?\s*\)/giu,
    (_, label: string, target: string) => allowedWikiTargets.has(target) ? `[${label}](wiki://${target})` : label)
}

function sanitizeSection(body: string): string {
  let fence: string | undefined
  const lines: string[] = []
  for (const line of body.split(/\r?\n/)) {
    const fenceLine = /^ {0,3}([`]{3,}|~{3,})(.*)$/.exec(line)
    if (fenceLine?.[1]) {
      const token = fenceLine[1]
      if (!fence) fence = token
      else if (token[0] === fence[0] && token.length >= fence.length && !fenceLine[2]?.trim()) fence = undefined
      lines.push(line)
      continue
    }
    if (!fence && /^ {0,3}(?:=+|-+)[ \t]*$/.test(line)) {
      const preceding = lines.at(-1)
      if (preceding?.trim() && !/^(?: {0,3})(?:#{1,6}[ \t]|>|[*+-][ \t]|[`~]{3,})/.test(preceding)) {
        lines[lines.length - 1] = `### ${preceding.trim()}`
        continue
      }
    }
    lines.push(fence ? line : line.replace(/^ {0,3}#{1,2}(?:[ \t]+|$)/, '### '))
  }
  if (fence) lines.push(fence)
  return lines.join('\n')
}

export function renderS2BodyMarkdown(value: unknown, allowedWikiTargets: ReadonlySet<string>) {
  const draft = parseWikiInput(StructuredCardDraftSchema, value, 'Invalid structured Wiki card draft')
  const [first, last] = anchors(draft)
  const title = filterWikiLinks(draft.title, allowedWikiTargets)
  if (!title.trim()) throw new ZhizhiError({ code: 'VALIDATION_FAILED', message: 'Structured Wiki card needs a title' })
  const sections = [first, ...draft.sections, last].map(section => ({
    heading: filterWikiLinks(section.heading, allowedWikiTargets),
    body: filterWikiLinks(section.body, allowedWikiTargets),
  }))
  const headings = new Set<string>()

  for (const { heading, body } of sections) {
    const normalizedHeading = heading.normalize('NFKC').toLowerCase()
      .replace(/\s+#+$/u, '').replace(/[\s*_`]/gu, '')
    if (heading.trim().length < 2 || !normalizedHeading) {
      throw new ZhizhiError({ code: 'VALIDATION_FAILED', message: 'Structured Wiki section needs a heading' })
    }
    if (headings.has(normalizedHeading)) {
      throw new ZhizhiError({ code: 'VALIDATION_FAILED', message: `Duplicate structured Wiki section: ${heading}` })
    }
    if (body.trim().length < 20 || !hasContent(body)) {
      throw new ZhizhiError({ code: 'VALIDATION_FAILED', message: `Structured Wiki section needs content: ${heading}` })
    }
    headings.add(normalizedHeading)
  }

  const bodyMarkdown = [
    `# ${title}`,
    ...sections.map(({ heading, body }) => `## ${heading}\n\n${sanitizeSection(body)}`),
  ].join('\n\n')
  if (bodyMarkdown.length > WIKI_CARD_HARD_MAX_CHARS) {
    throw new ZhizhiError({
      code: 'VALIDATION_FAILED',
      message: `Markdown body exceeds hard limit of ${WIKI_CARD_HARD_MAX_CHARS} characters`,
    })
  }
  return {
    cardKind: draft.kind,
    title,
    summary: draft.summary,
    bodyMarkdown,
    needsSplit: bodyMarkdown.length > WIKI_CARD_SOFT_MAX_CHARS,
  }
}
