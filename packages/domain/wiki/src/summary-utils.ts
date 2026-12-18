import { WIKI_FALLBACK_SUMMARY_CHARS } from '@zhizhi/contracts'

export function extractFallbackSummary(bodyMarkdown: string): string {
  const cleaned = bodyMarkdown
    .replace(/^\s*## 核心定义与解决的问题[ \t]*\r?\n+/, '')
    .replace(/^[\t ]*(?:`{3,}|~{3,}).*$/gm, '')
    .replace(/^[\t ]{0,3}#{1,6}[\t ]+/gm, '')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
    .replace(/\[([^\]]+)\]\(wiki:\/\/[a-zA-Z0-9_-]+\)/g, '$1')
  const paragraph = cleaned.trim().split(/\r?\n[\t ]*\r?\n/, 1)[0]?.replace(/\s+/g, ' ').trim() ?? ''
  const characters = Array.from(paragraph)
  if (characters.length <= WIKI_FALLBACK_SUMMARY_CHARS) return paragraph
  return `${characters.slice(0, WIKI_FALLBACK_SUMMARY_CHARS).join('')}...`
}
