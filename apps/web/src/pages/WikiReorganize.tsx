import { MeadowSelect } from '../MeadowSelect.tsx'
import { useState } from 'react'
import { useNavigate } from 'react-router'
import type { MergePreviewResult, SplitPreviewResult, WikiCardDetail } from '@zhizhi/contracts'
import { MarkdownPreview } from '../components/business/MarkdownPreview.tsx'
import { cardUrl, ReadingStatus, useAction, useReading, type LibraryAccess } from './WikiShared.tsx'

type Preview = { revision: string } & (
  | (MergePreviewResult & { source: WikiCardDetail['id'] })
  | SplitPreviewResult
)

export function Reorganize({ api, token, card, saved }: LibraryAccess & {
  card: WikiCardDetail
  saved: (updated: WikiCardDetail) => void
}) {
  const [mode, setMode] = useState<'merge' | 'split'>(card.needsSplit ? 'split' : 'merge')
  const cards = useReading('cards', () => api.listWikiCards(token))
  const [sourceId, setSourceId] = useState('')
  const [search, setSearch] = useState('')
  const matches = cards.data?.filter(item => item.id !== card.id &&
    item.title.toLocaleLowerCase().includes(search.trim().toLocaleLowerCase())) ?? []
  const [instruction, setInstruction] = useState('')
  const [preview, setPreview] = useState<Preview>()
  const { busy, run, failure } = useAction()
  const navigate = useNavigate()
  const source = cards.data?.find(c => c.id === sourceId)
  const merging = mode === 'merge'
  async function loadPreview() {
    if (merging && source) {
      const result = await api.previewWikiMerge(token, {
        targetCardId: card.id, sourceCardId: source.id, ...(instruction.trim() ? { mergeInstruction: instruction.trim() } : {}),
      })
      setPreview({ ...result, source: source.id })
    } else if (!merging) {
      setPreview(await api.previewWikiSplit(token, card.id, instruction.trim()))
    }
  }
  async function confirmChanges() {
    if (!preview) return
    if ('draft' in preview) {
      const draft = preview.draft
      const result = await api.mergeWikiCards(token, {
        targetCardId: card.id, sourceCardId: preview.source, cardKind: draft.cardKind, mergedTitle: draft.title,
        mergedBodyMarkdown: draft.bodyMarkdown, mergedSummary: draft.summary, mergedPersonalNote: draft.personalNote,
        mergedSourceRefs: draft.sourceRefs, changeSummary: draft.changeSummary,
      }, preview.revision)
      saved(result.card)
    } else {
      const result = await api.splitWikiCard(token, card.id, {
        cards: preview.draftCards, edges: preview.suggestedEdges,
      }, preview.revision)
      const first = result.createdCards[0]
      void navigate(first ? cardUrl(first.id) : '/wiki', { replace: true })
    }
  }
  return <div className="stack wiki-editor">
    <fieldset className="stack" disabled={busy || !!preview}>
      <div className="wrap">
        <button className="filter" aria-pressed={merging} onClick={() => setMode('merge')}>合并到此卡</button>
        <button className="filter" aria-pressed={!merging} onClick={() => setMode('split')}>拆分此卡</button>
      </div>
      {merging && (!cards.data ? <ReadingStatus state={cards}/> : <>
        {cards.data.length > 12 && <input type="search" className="input" placeholder="搜索知识卡"
          aria-label="按标题筛选要合并的卡片" value={search} onChange={(event) => {
            setSearch(event.target.value)
            setSourceId('')
          }}/>}
        <label>选择并入的知识卡
          <MeadowSelect aria-label="选择并入的知识卡" className="input" value={sourceId}
            disabled={!matches.length || busy || !!preview} onChange={e => setSourceId(e.target.value)}>
            <option value="">{matches.length ? `请选择 · ${matches.length} 张` : '没有匹配的知识卡'}</option>
            {matches.map(item => <option value={item.id} key={item.id}>{item.title}</option>)}
          </MeadowSelect>
        </label>
      </>)}
      <label>整理要求（可选）<textarea className="input" value={instruction} rows={2} onChange={e => setInstruction(e.target.value)}/></label>
    </fieldset>
    {!preview ? <button className="btn dark self-start" disabled={busy || (merging && !source)} onClick={() => void run(loadPreview)}>
      {busy ? '生成预览中…' : merging ? '预览合并' : '预览拆分'}</button> : <>
      {preview.isFaux && <p className="notice small">当前为模拟结果，确认后仍会真实修改知识库。</p>}
      {('draft' in preview ? [preview.draft] : preview.draftCards).map((draft, index) => <div key={index} className="unit">
        <h2>{draft.title}</h2>
        <MarkdownPreview api={api} token={token} markdown={draft.bodyMarkdown}/>
        {draft.personalNote && <p className="small">我的笔记 · {draft.personalNote}</p>}
      </div>)}
      {'draft' in preview ? <p className="error-text">
        确认后会删除《{source?.title}》，将其内容并入当前卡，迁移 {preview.impact.questionCount} 道题、{preview.impact.attemptCount} 次作答和
        {preview.impact.wrongBookCount} 条错题。
      </p> : <p className="error-text">
        确认后将删除原卡，建立 {preview.draftCards.length} 张新卡，并清除 {preview.clearImpact.questionCount} 道题、
        {preview.clearImpact.attemptCount} 次作答和 {preview.clearImpact.wrongBookCount} 条错题。
      </p>}
      <div className="wrap">
        <button className="btn" disabled={busy} onClick={() => setPreview(undefined)}>重新调整</button>
        <button className="btn dark" disabled={busy} onClick={() => void run(confirmChanges)}>
          {busy ? '保存中…' : merging ? '确认合并并删除被并入的卡' : '确认拆分并删除原卡'}</button>
      </div>
    </>}
    {failure}
  </div>
}
