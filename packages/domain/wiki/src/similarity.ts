import { cosineSimilarity } from '@zhizhi/cap-embedding'
import type { DuplicateCandidate } from '@zhizhi/contracts'

type SimilarityCard = { readonly title: string; readonly embedding: readonly number[] | null }

export function titleDiceSimilarity(left: string, right: string): number {
  const normalize = (title: string) => title.normalize('NFKC').toLowerCase().replace(/\s+/g, '')
  const a = normalize(left)
  const b = normalize(right)
  if (a === b) return 1
  const leftChars = Array.from(a)
  const rightChars = Array.from(b)
  if (leftChars.length < 2 || rightChars.length < 2) return 0

  const counts = new Map<string, number>()
  for (let index = 1; index < leftChars.length; index += 1) {
    const pair = leftChars.slice(index - 1, index + 1).join('')
    counts.set(pair, (counts.get(pair) ?? 0) + 1)
  }
  let intersection = 0
  for (let index = 1; index < rightChars.length; index += 1) {
    const pair = rightChars.slice(index - 1, index + 1).join('')
    const remaining = counts.get(pair) ?? 0
    if (remaining > 0) {
      intersection += 1
      counts.set(pair, remaining - 1)
    }
  }
  return (2 * intersection) / (leftChars.length + rightChars.length - 2)
}

export function scoreCardSimilarity(
  left: SimilarityCard, right: SimilarityCard, useEmbedding = true,
): Pick<DuplicateCandidate, 'similarity' | 'titleSimilarity' | 'vectorSimilarity'> {
  const titleSimilarity = titleDiceSimilarity(left.title, right.title)
  const vectorSimilarity = useEmbedding && left.embedding && right.embedding
    ? Math.max(0, cosineSimilarity(left.embedding, right.embedding))
    : null
  const similarity = vectorSimilarity === null
    ? titleSimilarity
    : Math.max(vectorSimilarity, 0.7 * vectorSimilarity + 0.3 * titleSimilarity)
  return { similarity, titleSimilarity, vectorSimilarity }
}
