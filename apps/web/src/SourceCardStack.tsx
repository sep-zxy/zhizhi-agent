import { useEffect, useState, type ReactNode } from 'react'
import type { ClientJobItem, ClientSourceItem, ZhizhiApiClient } from '@zhizhi/client-core'
import type { WikiCardSummary } from '@zhizhi/contracts'
import { CardStack, type StackPage } from './CardStack.tsx'
import { MarkdownPreview } from './MarkdownPreview.tsx'

interface SourceStackProps {
  api: ZhizhiApiClient
  accessToken: string
  source: ClientSourceItem
  jobs: readonly ClientJobItem[]
  refresh: number
  children: ReactNode
}

type SavedCardProps = Pick<SourceStackProps, 'api' | 'accessToken' | 'refresh'> & { card: WikiCardSummary }

function SavedCard({ api, accessToken, card, refresh }: SavedCardProps) {
  const [markdown, setMarkdown] = useState('')
  const [error, setError] = useState('')
  useEffect(() => {
    let current = true
    void api.getWikiCard(accessToken, card.id).then((detail) => {
      if (current) {
        setMarkdown(detail.bodyMarkdown)
        setError('')
      }
    }).catch((err: unknown) => { if (current) setError(err instanceof Error ? err.message : String(err)) })
    return () => { current = false }
  }, [api, accessToken, card.id, card.currentVersionNo, refresh])

  return <>
    <span className="tag">已保存 · v{card.currentVersionNo}</span>
    <div className="source-stack-body grow">
      {error ? <p className="error-text" role="alert">{error}</p>
        : markdown ? <MarkdownPreview markdown={markdown} accessToken={accessToken} api={api}/>
          : <p role="status" className="muted">正在读取知识卡…</p>}
    </div>
  </>
}

export function SourceCardStack({ api, accessToken, source, jobs, refresh, children }: SourceStackProps) {
  const [selected, setSelected] = useState('original')
  const [cards, setCards] = useState<WikiCardSummary[]>([])
  const [error, setError] = useState('')
  useEffect(() => {
    let current = true
    void api.listSourceCards(accessToken, source.id).then((list) => {
      if (current) {
        setCards(list)
        setError('')
      }
    }).catch((err: unknown) => { if (current) setError(err instanceof Error ? err.message : String(err)) })
    return () => { current = false }
  }, [api, accessToken, source.id, source.updatedAt, refresh])

  const drafts = jobs.flatMap((job) => {
    const draft = job.result?.wikiCardDraft
    return draft?.sourceId === source.id && job.status === 'succeeded' ? [{ jobId: job.id, ...draft }] : []
  })
  const pages: [StackPage, ...StackPage[]] = [
    {
      id: 'original', label: `原文：${source.title}`, title: source.title, eyebrow: 'SOURCE / 原文', faceClass: 'source-paper',
      content: <div className="source-stack-body grow">
        {error && <p className="error-text" role="alert">读取关联知识卡失败：{error}</p>}
        {children}
      </div>,
    },
    ...cards.map(card => ({
      id: `card-${card.id}`, label: `知识卡：${card.title}`, title: card.title, eyebrow: 'KNOWLEDGE / 知识卡',
      content: <SavedCard api={api} accessToken={accessToken} card={card} refresh={refresh}/>,
    })),
    ...drafts.map(draft => ({
      id: `draft-${draft.jobId}`, label: `草稿：${draft.title}`, title: draft.title, eyebrow: 'DRAFT / 待确认草稿',
      content: <div className="source-stack-body grow">
        <MarkdownPreview markdown={draft.bodyMarkdown} accessToken={accessToken} api={api}/>
      </div>,
    })),
  ]
  const active = pages.find(page => page.id === selected) ?? pages[0]
  return <CardStack pages={pages} selected={active.id} onSelect={setSelected} paginator
    rearHint={active.id === 'original' ? `${cards.length} 张卡片 · ${drafts.length} 份草稿` : ''}/>
}
