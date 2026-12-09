const segmenter = new Intl.Segmenter('zh-CN', { granularity: 'word' })
const englishStopWords = new Set(['a', 'an', 'and', 'of', 'or', 'the', 'to'])
const chineseStopWords = new Set(['一个', '一些', '这个', '那个', '以及'])

export function extractSearchTerms(markdown: string): string {
  const text = markdown.normalize('NFKC')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/^(?:\s*)[`~]{3,}[^\r\n]*$/gm, ' ')
    .replace(/!?\[([^\]]*)\]\(\S+?(?:[ \t]+["'][^"'\r\n]*["'])?\)/g, ' $1 ')
    .replace(/(?:https?:\/\/|wiki:\/\/|asset:\/\/)\S+/giu, ' ')
    .replace(/<[^>\r\n]+>/g, ' ')
  const terms = new Set<string>()

  for (const token of text.toLowerCase().match(/[a-z0-9]+(?:[_-]+[a-z0-9]+)*/g) ?? []) {
    if (!englishStopWords.has(token)) terms.add(token)
  }

  for (const { segment, isWordLike } of segmenter.segment(text)) {
    if (isWordLike && /^\p{Script=Han}{2,}$/u.test(segment) && !chineseStopWords.has(segment)) terms.add(segment)
  }

  for (const run of text.match(/\p{Script=Han}+/gu) ?? []) {
    const chars = [...run]
    for (let index = 1; index < chars.length; index += 1) {
      const pair = chars.slice(index - 1, index + 1).join('')
      if (!chineseStopWords.has(pair)) terms.add(pair)
    }
  }
  return [...terms].sort().join(' ')
}
