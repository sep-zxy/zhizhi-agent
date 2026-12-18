import { describe, expect, it } from 'vitest'
import { extractSearchTerms } from '../src/search-terms.ts'

describe('Wiki search terms', () => {
  it('sorts and deduplicates SQL-ready Chinese and English terms', () => {
    const terms = extractSearchTerms('缓存穿透 缓存穿透，409 CONFLICT conflict Claude-Code CACHE_LOCK').split(' ')
    expect(terms).toEqual([...new Set(terms)].sort())
    expect(terms).toEqual(expect.arrayContaining(['409', 'conflict', 'claude-code', 'cache_lock', '缓存', '存穿', '穿透']))
  })

  it('indexes Markdown link labels and code tokens without syntax, URLs or simple stop words', () => {
    const markdown = [
      '# 搜索', '- **important** and the [标记词](https://host.test/do-not-index)',
      '[旧卡](wiki://crd_private)', '```python', 'HTTP_409', '```', '<!-- secret-comment -->',
    ].join('\n')
    const terms = extractSearchTerms(markdown).split(' ')
    expect(terms).toEqual(expect.arrayContaining(['important', '搜索', '标记', 'http_409']))
    for (const removed of ['host', 'do-not-index', 'crd_private', 'https', 'python', 'the', 'and', 'secret-comment']) {
      expect(terms).not.toContain(removed)
    }
  })

  it('normalizes full-width Latin and returns an empty bag for formatting alone', () => {
    expect(extractSearchTerms('ＣＯＮＦＬＩＣＴ ４０９')).toBe('409 conflict')
    expect(extractSearchTerms('# \n* ` ~ 与')).toBe('')
  })
})
