import type { WikiSearchHit } from '@zhizhi/contracts'

export interface RerankerProvider {
  rerank(query: string, candidates: readonly WikiSearchHit[]): readonly WikiSearchHit[] | Promise<readonly WikiSearchHit[]>
}

export class NoopReranker implements RerankerProvider {
  rerank(_query: string, candidates: readonly WikiSearchHit[]): readonly WikiSearchHit[] {
    return candidates
  }
}
