import { sql, type SQL } from 'drizzle-orm'
import { wikiCards } from '@zhizhi/db'
import { extractSearchTerms } from './search-terms.ts'

export function hasKeyword(field: SQL, words: readonly string[]): SQL {
  return sql`EXISTS (
    SELECT 1 FROM jsonb_array_elements_text(${JSON.stringify(words)}::jsonb) AS tokens(word)
    WHERE strpos(lower(${field}), tokens.word) > 0
  )`
}

export function hasTerm(field: SQL, terms: readonly string[]): SQL {
  return sql`(string_to_array(${field}, ' ') && ARRAY(SELECT jsonb_array_elements_text(${JSON.stringify(terms)}::jsonb)))`
}

export function cardKeywordQuery(query: string) {
  const phrase = query.normalize('NFKC').toLowerCase().trim().replace(/\s+/g, ' ')
  const terms = extractSearchTerms(phrase).split(' ').filter(Boolean)
  const words = [...new Set([phrase, ...phrase.split(' '), ...terms])].sort((a, b) => b.length - a.length)
  const title = hasKeyword(sql`${wikiCards.title}`, words)
  const summary = hasKeyword(sql`${wikiCards.summary}`, words)
  const body = hasTerm(sql`${wikiCards.searchTerms}`, terms)
  const match = sql`(${title} OR ${summary} OR ${body})`

  // 正文索引按词去重排序，不能据此判定短语连续。允许不同字段共同覆盖查询中的所有词。
  const allTerms = terms.length < 2 ? sql`false` : sql`NOT EXISTS (
    SELECT 1 FROM jsonb_array_elements_text(${JSON.stringify(terms)}::jsonb) AS tokens(word)
    WHERE strpos(lower(${wikiCards.title}), tokens.word) = 0
      AND strpos(lower(${wikiCards.summary}), tokens.word) = 0
      AND strpos(' ' || ${wikiCards.searchTerms} || ' ', ' ' || tokens.word || ' ') = 0
  )`
  // 同一档内保留标题、简介、正文的 3:2:1 权重。档距大于三项总和，排序先于候选截断。
  const tier = sql`CASE
    WHEN lower(${wikiCards.title}) = ${phrase} THEN 4
    WHEN strpos(lower(${wikiCards.title}), ${phrase}) > 0 THEN 3
    WHEN strpos(lower(${wikiCards.summary}), ${phrase}) > 0 THEN 2
    WHEN ${allTerms} THEN 1
    ELSE 0 END`
  const score = sql<number>`(${tier} * 7 + ${title}::int * 3 + ${summary}::int * 2 + ${body}::int)`
  return { words, terms, match, score }
}
