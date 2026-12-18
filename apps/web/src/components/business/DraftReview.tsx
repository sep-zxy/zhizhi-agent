import { memo, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { Link } from 'react-router'
import type { ClientSourceItem, ZhizhiApiClient } from '@zhizhi/client-core'
import { WIKI_CARD_HARD_MAX_CHARS, type WikiCardDraftItem } from '@zhizhi/contracts'
import { Feedback, Icon, PillButton, TextField } from '../ui/index.tsx'
import { MarkdownPreview } from './MarkdownPreview.tsx'
import './draft-review.css'

const ReferenceText = memo(MarkdownPreview)

export interface EditableDraft {
  readonly key: string
  readonly sourceDraftId?: WikiCardDraftItem['draftId']
  readonly title: string
  readonly bodyMarkdown: string
  readonly excerpt?: string
  readonly topics?: readonly string[]
  readonly mergeReason?: string
  readonly appendTarget?: WikiCardDraftItem['targetCardId']
  readonly selected: boolean
}

interface ReviewProps {
  readonly api: ZhizhiApiClient
  readonly token: string
  readonly source: ClientSourceItem
  readonly original: string
  readonly drafts: readonly EditableDraft[]
  readonly busy: boolean
  readonly error: string | null
  readonly edit: (key: string, patch: Partial<EditableDraft>) => void
  readonly onSelectAll: (selected: boolean) => void
  readonly save: () => void
}

// 时间码、章节名也可能是锚点，只有唯一命中的原句才作为摘录高亮。
function findExcerpt(original: string, draft: EditableDraft) {
  if (!draft.sourceDraftId) return
  const statements = draft.bodyMarkdown.split(/\n|(?<=[。！？])/u)
  return [draft.excerpt, ...statements].find((line) => {
    if (!line || line.length < 9 || line.length > 250 || /^[#>|!`]/u.test(line)) return false
    const start = original.indexOf(line)
    return start !== -1 && start === original.lastIndexOf(line)
  })
}

export function DraftReview({ api, token, source, original, drafts, busy, error, edit, onSelectAll, save }: ReviewProps) {
  const [current, setCurrent] = useState('')
  const [editing, setEditing] = useState(false)
  const [compare, setCompare] = useState(false)
  const [showGuide, setShowGuide] = useState(false)
  const active = drafts.find(item => item.key === current) ?? drafts[0]
  const index = active ? drafts.indexOf(active) : -1
  const previous = drafts[index - 1]
  const next = drafts[index + 1]
  const guide = source.frontmatterJson.readingGuide
  const selected = drafts.filter(item => item.selected).length
  const reference = useRef<HTMLDivElement>(null)
  const selectAll = useRef<HTMLInputElement>(null)
  const list = useRef<HTMLDivElement>(null)
  const excerpt = useMemo(() => active && !showGuide && !editing ? findExcerpt(original, active) : undefined,
    [active, showGuide, original, editing])

  useLayoutEffect(() => {
    if (selectAll.current) selectAll.current.indeterminate = selected > 0 && selected < drafts.length
  }, [selected, drafts.length])

  useLayoutEffect(() => {
    const view = reference.current
    if (!view) return
    const match = view.querySelector('mark')
    view.scrollTop = match ? view.scrollTop + match.getBoundingClientRect().top - view.getBoundingClientRect().top - 54 : 0
  }, [excerpt, showGuide, active?.key, compare])

  useLayoutEffect(() => {
    const view = list.current
    const entry = view?.querySelector<HTMLElement>('[data-current=true]')
    if (view && entry) view.scrollTop = entry.offsetTop - 10
  }, [active?.key, compare])

  function focusDraft(key: string) {
    if (key === active?.key) return
    setCurrent(key)
    setEditing(false)
    setShowGuide(false)
  }

  return <div className="source-picker" data-compare={compare}>
    <aside className="draft-reference">
      <div className="draft-tabs">
        <button aria-pressed={!showGuide} onClick={() => setShowGuide(false)}>原文</button>
        {guide && <button aria-pressed={showGuide} onClick={() => setShowGuide(true)}>导读</button>}
        <button className="draft-hide" onClick={() => setCompare(false)}>收起 ↑</button>
      </div>
      <div ref={reference} className="draft-paper" tabIndex={0}>
        <h3>{source.title}</h3>
        <ReferenceText api={api} token={token} markdown={showGuide && guide ? guide : original} highlight={excerpt}/>
      </div>
    </aside>
    <div className="draft-list" ref={list}>
      {drafts.map((item) => {
        const open = item.key === active?.key
        const label = item.title.trim() || '未命名知识卡'
        return <section key={item.key} data-current={open} className="draft-sheet">
          <header>
            <label>
              <input type="checkbox" aria-label={label} checked={item.selected} disabled={busy}
                onChange={(e) => {
                  if (e.target.checked) focusDraft(item.key)
                  edit(item.key, { selected: e.target.checked })
                }}/>
            </label>
            {open ? <h3 className="draft-title">{label}</h3> :
              <button className="draft-title" onClick={() => focusDraft(item.key)}>
                <span>{label}</span><Icon name="arrow"/>
              </button>}
          </header>
          {open && <>
            <div className="draft-meta">
              {item.topics?.[0] && <span title={'建议主题 · ' + item.topics.join('、')}>{item.topics[0]}</span>}
              {item.excerpt && item.excerpt !== excerpt && <small title={item.excerpt}>{item.excerpt}</small>}
              <button disabled={busy} onClick={() => setEditing(!editing)}>{editing ? '预览' : '编辑'}</button>
              <button className="draft-compare" aria-pressed={compare} onClick={() => setCompare(!compare)}>
                <Icon name="file"/>对照
              </button>
            </div>
            {editing ? <div className="zz-stack">
              <TextField label="知识卡标题" value={item.title} disabled={busy} maxLength={200}
                onChange={e => edit(item.key, { title: e.target.value })} />
              <label className="zz-field">知识卡正文
                <textarea className="zz-field-control zz-editor" value={item.bodyMarkdown} disabled={busy}
                  onChange={e => edit(item.key, { bodyMarkdown: e.target.value })} />
                <span className="caption muted">{item.bodyMarkdown.length} / {WIKI_CARD_HARD_MAX_CHARS} 字</span>
              </label>
            </div> : <MarkdownPreview markdown={item.bodyMarkdown} token={token} api={api}/>}
            {item.appendTarget && <div className="draft-overlap">
              <Link target="_blank" rel="noopener" to={`/wiki/cards/${item.appendTarget}`}>对比相似卡 ↗</Link>
              <span>保存为新卡</span>
              {item.mergeReason && <p>{item.mergeReason}</p>}
            </div>}
          </>}
        </section>
      })}
    </div>
    <footer className="source-save">
      {error && <Feedback tone="error">{error}</Feedback>}
      {drafts.length > 1 && <label className="zz-check">
        <input type="checkbox" ref={selectAll} disabled={busy} checked={selected === drafts.length}
          onChange={event => onSelectAll(event.target.checked)} />全选
      </label>}
      {drafts.length > 1 && <nav aria-label="切换候选卡" className="draft-nav">
        <button aria-label="上一张" disabled={!previous} onClick={() => previous && focusDraft(previous.key)}><Icon name="arrow"/></button>
        <span aria-live="polite">{index + 1}/{drafts.length}</span>
        <button aria-label="下一张" disabled={!next} onClick={() => next && focusDraft(next.key)}><Icon name="arrow"/></button>
      </nav>}
      <PillButton variant="accent" disabled={!selected || busy}
        loadingLabel={busy ? '正在保存…' : undefined} onClick={save}>
        {selected ? `保存 ${selected} 张卡` : '保存'}
      </PillButton>
    </footer>
  </div>
}
