import { useEffect, useLayoutEffect, useRef, useState, type ReactElement, type ReactNode } from 'react'
import { Link } from 'react-router'
import type { ClientSourceItem, ZhizhiApiClient } from '@zhizhi/client-core'
import { WIKI_CARD_HARD_MAX_CHARS, type SourceDisposition, type WikiCardDetail, type WikiCardDraftItem, type WikiCardSummary } from '@zhizhi/contracts'
import { DispositionField } from './SourceImportDialog.tsx'
import { MarkdownPreview, SourceImage } from './MarkdownPreview.tsx'
import { Feedback, Icon, PillButton, StatusTag, TextButton, TextField } from '../ui/index.tsx'
import { errorMessage, formatDate } from '../../format.ts'
import { CardStack, type StackPage } from '../../CardStack.tsx'

interface EditableDraft {
  readonly key: string
  readonly sourceDraftId?: WikiCardDraftItem['draftId']
  readonly title: string
  readonly bodyMarkdown: string
  readonly excerpt?: string
  readonly appendTarget?: WikiCardDraftItem['targetCardId']
  readonly selected: boolean
}

function sourceDrafts(source: ClientSourceItem): EditableDraft[] {
  const drafts = source.frontmatterJson.wikiCardDrafts
  if (drafts?.length) return drafts.map(draft => ({
    key: draft.draftId,
    sourceDraftId: draft.draftId,
    title: draft.title,
    bodyMarkdown: draft.bodyMarkdown,
    selected: draft.selectedByDefault,
    ...(draft.excerptAnchor ? { excerpt: draft.excerptAnchor } : {}),
    ...(draft.actionHint === 'append_existing' && draft.targetCardId ? { appendTarget: draft.targetCardId } : {}),
  }))
  if (source.disposition === 'wiki_card') return []
  return [{ key: `${source.id}-source`, title: source.title, bodyMarkdown: source.standardMarkdown, selected: true }]
}

function ReadingGuide({ markdown, api, token }: {
  readonly markdown: string
  readonly api: ZhizhiApiClient
  readonly token: string
}): ReactElement {
  const article = useRef<HTMLDivElement>(null)
  const [chapters, setChapters] = useState<string[]>([])
  const nextSection = markdown.indexOf('\n## ')
  const foldInfo = /^## 视频基本信息\s*\n/.test(markdown) && nextSection > 0
  const content = foldInfo ? markdown.slice(nextSection + 1) : markdown
  useLayoutEffect(() => {
    const headings = article.current?.querySelectorAll('h2')
    if (headings) setChapters(Array.from(headings, heading => heading.innerText))
  }, [content])
  return <>
    <div className="guide-tools">
      {chapters.length > 1 && <select aria-label="跳转到导读章节" value="" onChange={(event) => {
        const heading = article.current?.querySelectorAll('h2')[Number(event.currentTarget.value)]
        if (!heading) return
        heading.tabIndex = -1
        heading.focus({ preventScroll: true })
        heading.scrollIntoView({ block: 'start' })
      }}>
        <option value="" disabled>跳转章节 · {chapters.length} 节</option>
        {chapters.map((title, index) => <option value={index} key={index}>{title}</option>)}
      </select>}
      {foldInfo && <details>
        <summary>视频信息</summary>
        <MarkdownPreview markdown={markdown.slice(0, nextSection)} token={token} api={api} />
      </details>}
    </div>
    <div ref={article}><MarkdownPreview markdown={content} token={token} api={api} /></div>
  </>
}

function SavedCard({ api, token, card }: {
  readonly api: ZhizhiApiClient
  readonly token: string
  readonly card: WikiCardSummary
}): ReactElement {
  const [body, setBody] = useState('')
  const [error, setError] = useState<string | null>(null)
  useEffect(() => {
    let active = true
    void api.getWikiCard(token, card.id).then((detail) => {
      if (active) setBody(detail.bodyMarkdown)
    }).catch((reason: unknown) => {
      if (active) setError(errorMessage(reason))
    })
    return () => { active = false }
  }, [api, token, card.id])

  return <div className="stack">
    <div className="wrap">
      <span className="tag">已保存 · v{card.currentVersionNo}</span>
      <span className="small muted">{formatDate(card.updatedAt)} 更新</span>
    </div>
    {error ? <Feedback tone="error">{error}</Feedback> : body
      ? <MarkdownPreview markdown={body} token={token} api={api} />
      : <p role="status" className="muted">正在读取知识卡…</p>}
  </div>
}

export function SourceWorkbench({ source, api, token, onUpdated, onSaved, savedCardIds, onDraftSaved, refresh = 0 }: {
  readonly refresh?: number
  readonly source: ClientSourceItem
  readonly api: ZhizhiApiClient
  readonly token: string
  readonly onUpdated: (source: ClientSourceItem) => void
  readonly onSaved: (message: ReactNode) => void
  readonly savedCardIds: ReadonlyMap<string, WikiCardDetail['id']>
  readonly onDraftSaved: (key: string, cardId: WikiCardDetail['id']) => void
}): ReactElement {
  const guide = source.frontmatterJson.readingGuide
  const [selected, setSelected] = useState<string>(guide ? 'guide' : 'original')
  const [editingDraft, setEditingDraft] = useState<string | null>(null)
  const readingPositions = useRef(new Map<string, number>())
  const body = useRef<HTMLDivElement>(null)
  const [related, setRelated] = useState<WikiCardSummary[]>([])
  const [relatedError, setRelatedError] = useState<string | null>(null)
  useEffect(() => {
    let active = true
    void api.listSourceCards(token, source.id).then((cards) => {
      if (active) {
        setRelated(cards)
        setRelatedError(null)
      }
    }).catch((reason: unknown) => {
      if (active) setRelatedError(errorMessage(reason))
    })
    return () => { active = false }
  }, [api, token, source.id, source.updatedAt, refresh])

  const [title, setTitle] = useState(source.title)
  const [markdown, setMarkdown] = useState(source.standardMarkdown)
  const [disposition, setDisposition] = useState<SourceDisposition>(source.disposition)
  const [removedKeys, setRemovedKeys] = useState<string[]>([])
  const [drafts, setDrafts] = useState(() => sourceDrafts(source))
  const [busy, setBusy] = useState<'source' | 'drafts' | null>(null)
  const [error, setError] = useState<string | null>(null)
  const savedCards = new Map(savedCardIds)
  for (const draft of source.frontmatterJson.wikiCardDrafts ?? []) {
    if (draft.savedCardId) savedCards.set(draft.draftId, draft.savedCardId)
  }
  const pending = drafts.filter(draft => !savedCards.has(draft.key))
  const selectedDrafts = pending.filter(draft => draft.selected)
  const changed = title !== source.title || markdown !== source.standardMarkdown
    || disposition !== source.disposition || removedKeys.length > 0
  const origin = source.frontmatterJson.originRef
  const originUrl = origin.url && /^https?:\/\//i.test(origin.url) ? origin.url : undefined

  function editDraft(key: string, patch: Partial<EditableDraft>): void {
    setDrafts(items => items.map(item => item.key === key ? { ...item, ...patch } : item))
  }

  async function saveSource(): Promise<void> {
    setBusy('source')
    setError(null)
    try {
      const updated = await api.updateSource(token, source.id, {
        title: title.trim(), standardMarkdown: markdown, disposition, removeAssetKeys: removedKeys,
      })
      setTitle(updated.title)
      setMarkdown(updated.standardMarkdown)
      setDisposition(updated.disposition)
      setRemovedKeys([])
      const retainedAssets = new Set(updated.frontmatterJson.assets.map(asset => asset.url))
      const deletedAssets = new Set(source.frontmatterJson.assets.map(asset => asset.url).filter(url => !retainedAssets.has(url)))
      const retainedDrafts = new Set(updated.frontmatterJson.wikiCardDrafts?.map(item => item.draftId))
      setDrafts(items => items.filter(item => !item.sourceDraftId || retainedDrafts.has(item.sourceDraftId)).map(item => ({
        ...item,
        title: item.key === `${source.id}-source` && item.title === source.title ? updated.title : item.title,
        bodyMarkdown: item.bodyMarkdown === source.standardMarkdown ? updated.standardMarkdown : item.bodyMarkdown
          .replace(/!?\[[^\]\n]*\]\(<?(asset:\/\/[^\s)>]+)>?(?:\s+"[^"\n]*")?\)/g,
            (match, url: string) => deletedAssets.has(url) ? '' : match)
          .replace(/asset:\/\/[^\s)>]+/g, url => deletedAssets.has(url) ? '' : url),
      })))
      onUpdated(updated)
      onSaved('来源修改已保存')
    } catch (reason) {
      setError(errorMessage(reason))
    } finally {
      setBusy(null)
    }
  }

  async function saveDrafts(items: readonly EditableDraft[]): Promise<void> {
    if (items.length === 0 || busy) return
    if (items.some(item => !item.title.trim() || !item.bodyMarkdown.trim())) {
      setError('请填写待保存知识卡的标题和正文。')
      return
    }
    if (items.some(item => item.bodyMarkdown.length > WIKI_CARD_HARD_MAX_CHARS)) {
      setError(`请把每张知识卡的正文精简至 ${WIKI_CARD_HARD_MAX_CHARS} 字以内。`)
      return
    }
    setBusy('drafts')
    setError(null)
    let savedCount = 0
    let todoId = source.todoId
    let savedCardId: WikiCardDetail['id'] | undefined
    try {
      for (const draft of items) {
        const card = await api.createWikiCard(token, {
          title: draft.title.trim(),
          bodyMarkdown: draft.bodyMarkdown,
          sourceRefs: [{
            sourceId: source.id,
            title: source.title,
            ...(originUrl ? { url: originUrl } : {}),
            ...(draft.excerpt ? { excerpt: draft.excerpt } : {}),
          }],
          ...(todoId ? { todoId } : {}),
          ...(draft.sourceDraftId ? { sourceDraftId: draft.sourceDraftId } : {}),
        })
        todoId = undefined
        savedCardId = card.id
        setRelated(cards => [card, ...cards.filter(item => item.id !== card.id)])
        onDraftSaved(draft.key, card.id)
        savedCount += 1
      }
    } catch (reason) {
      setError(`已保存 ${savedCount} 张，本次保存已停止。${errorMessage(reason)}`)
    } finally {
      setBusy(null)
      if (savedCardId) {
        setSelected(`card-${savedCardId}`)
        onSaved(<span>已保存 {savedCount} 张知识卡 · <Link to={`/wiki/cards/${savedCardId}`}>查看已保存知识卡</Link></span>)
      }
    }
  }

  const firstDraft = pending[0]
  const firstCard = related[0]
  const sourceInfo = <div className="wrap source-credit muted">
    <span>{origin.label}</span><time dateTime={source.createdAt}>{formatDate(source.createdAt)}</time>
    {originUrl && <a className="zz-inline-link" href={originUrl} target="_blank" rel="noreferrer">查看原始来源 ↗</a>}
  </div>
  const repeatedHeading = `# ${source.title}\n`
  const original = markdown.startsWith(repeatedHeading) ? markdown.slice(repeatedHeading.length) : markdown
  const pages: [StackPage, ...StackPage[]] = [{
    id: 'original', label: `原文：${source.title}`, title: source.title, eyebrow: 'SOURCE / 原文', faceClass: 'source-paper',
    content: <div className="stack">
      {sourceInfo}
      {!guide && source.disposition === 'wiki_card' && <p className="small muted">
        暂无 AI 导读，以下为原文。<Link className="zz-inline-link" to="/settings">检查模型设置</Link>
      </p>}
      <MarkdownPreview markdown={original} token={token} api={api} />
      <hr />
      <details className="source-options">
        <summary>{changed ? '编辑来源 · 有未保存的修改' : '编辑来源与配图'}</summary>
        <form className="zz-stack" onSubmit={(event) => {
          event.preventDefault()
          void saveSource()
        }}>
          <TextField label="来源标题" value={title} required maxLength={200} disabled={busy !== null}
            onChange={event => setTitle(event.target.value)} />
          <DispositionField editing value={disposition} onChange={setDisposition} disabled={busy !== null} />
          {guide && <Feedback>修改原文会清除基于旧内容生成的导读，已保存的知识卡不变。</Feedback>}
          <label className="zz-field">Markdown 正文
            <textarea className="zz-field-control zz-editor" value={markdown} required disabled={busy !== null}
              onChange={event => setMarkdown(event.target.value)} />
          </label>
          {source.frontmatterJson.assets.length > 0 && <div className="zz-stack">
            <h3>配图</h3>
            <div className="zz-asset-grid">
              {source.frontmatterJson.assets.map((asset) => {
                const key = asset.url.startsWith('asset://') ? asset.url.slice(8) : null
                const removed = key !== null && removedKeys.includes(key)
                return <figure className="zz-unit zz-stack" key={asset.id}>
                  <SourceImage api={api} token={token} src={asset.url} alt={asset.caption ?? '来源配图'} />
                  <figcaption className="zz-small">{asset.caption ?? asset.id}</figcaption>
                  {key && <TextButton disabled={busy !== null} onClick={() => setRemovedKeys(keys => removed
                    ? keys.filter(item => item !== key) : [...keys, key])}>{removed ? '撤销移除' : '移除此图'}</TextButton>}
                  {removed && <StatusTag status="error">保存时删除</StatusTag>}
                </figure>
              })}
            </div>
          </div>}
          {removedKeys.length > 0 && <Feedback>
            保存后将移除选中的 {removedKeys.length} 张配图及正文引用。其他知识卡仍使用的图片会继续保留。
          </Feedback>}
          <div><PillButton type="submit" disabled={!changed || busy !== null} loadingLabel={busy === 'source' ? '保存中…' : undefined}>
            {removedKeys.length ? `保存修改并删除 ${removedKeys.length} 张配图` : '保存修改'}
          </PillButton></div>
        </form>
      </details>
      <details className="source-options">
        <summary>来源详情</summary>
        <pre className="zz-code">{JSON.stringify({
          sourceId: source.id,
          pluginId: source.pluginId,
          disposition: source.disposition,
          contentHash: source.contentHash,
          createdAt: source.createdAt,
          updatedAt: source.updatedAt,
          frontmatter: source.frontmatterJson,
        }, null, 2)}</pre>
      </details>
    </div>,
  }]
  const heading = guide?.match(/^# ([^\n]+)\n+/)
  if (guide) pages.push({
    id: 'guide', label: `导读：${source.title}`, title: heading?.[1] ?? source.title, eyebrow: 'GUIDE / 整篇导读', faceClass: 'source-paper',
    content: <div className="stack">
      {sourceInfo}
      <ReadingGuide markdown={heading ? guide.slice(heading[0].length) : guide} token={token} api={api} />
      <p className="small muted source-postscript">导读由 AI 根据原文生成，重要术语和数字请核对原文。{firstDraft && '只保存你想留下的知识卡，导读可随时回看。'}</p>
    </div>,
  })

  for (const [index, draft] of pending.entries()) {
    pages.push({
      id: draft.key, label: `候选卡：${draft.title}`, title: draft.title || '未命名知识卡',
      eyebrow: `DRAFT / 候选卡 ${index + 1} · 共 ${pending.length} 张`,
      content: selected === draft.key && <div className="stack">
        {pending.length > 1 && <details className="source-options source-selection">
          <summary>批量选卡 · 已选 {selectedDrafts.length} / {pending.length} 张</summary>
          {pending.map(item => <div className="wrap" key={item.key}>
            <label className="zz-check small">
              <input type="checkbox" checked={item.selected} disabled={busy !== null}
                onChange={event => editDraft(item.key, { selected: event.target.checked })} />
              {item.title || '未命名知识卡'}
            </label>
            <button type="button" className="text-btn" disabled={item.key === draft.key} onClick={() => setSelected(item.key)}>
              {item.key === draft.key ? '正在预览' : '预览'}
            </button>
          </div>)}
          <div className="wrap">
            <label className="zz-check small">
              <input type="checkbox" disabled={busy !== null} checked={selectedDrafts.length === pending.length}
                onChange={event => setDrafts(items => items.map(item => ({ ...item, selected: event.target.checked })))} />
              全选待保存草稿
            </label>
            <button type="button" className="btn compact dark" disabled={busy !== null || !selectedDrafts.length}
              onClick={() => void saveDrafts(selectedDrafts)}>保存已选（{selectedDrafts.length} 张）</button>
          </div>
        </details>}
        {editingDraft === draft.key ? <div className="stack">
          <TextField label="知识卡标题" value={draft.title} disabled={busy !== null}
            onChange={event => editDraft(draft.key, { title: event.target.value })} />
          <label className="zz-field">知识卡正文
            <textarea className="zz-field-control zz-editor" value={draft.bodyMarkdown} disabled={busy !== null}
              onChange={event => editDraft(draft.key, { bodyMarkdown: event.target.value })} />
            <span className="caption muted">{draft.bodyMarkdown.length} / {WIKI_CARD_HARD_MAX_CHARS} 字</span>
          </label>
        </div> : <>
          {draft.excerpt && <blockquote className="source-quote small">{draft.excerpt}</blockquote>}
          <MarkdownPreview markdown={draft.bodyMarkdown} token={token} api={api} />
          {draft.appendTarget && <Link className="zz-inline-link small" to={`/wiki/cards/${draft.appendTarget}`}>查看建议补入的旧卡（保存将新建）</Link>}
        </>}
      </div>,
    })
  }

  for (const card of related) pages.push({
    id: `card-${card.id}`, label: `知识卡：${card.title}`, title: card.title, eyebrow: 'KNOWLEDGE / 知识卡',
    content: <SavedCard key={card.currentVersionNo} token={token} api={api} card={card} />,
  })

  const active = pages.find(page => page.id === selected) ?? pages[0]
  const activeDraft = pending.find(item => item.key === active.id)
  const activeCard = related.find(card => `card-${card.id}` === active.id)
  const editing = activeDraft && editingDraft === activeDraft.key
  const draftIndex = pending.findIndex(item => item.key === active.id)
  const nextDraft = pending[draftIndex + 1] ?? firstDraft

  const readingKey = editing ? `edit-${active.id}` : active.id
  useLayoutEffect(() => {
    if (body.current) body.current.scrollTop = readingPositions.current.get(readingKey) ?? 0
  }, [readingKey])

  active.content = <>
    <div className="wrap source-face-links" role="group" aria-label="来源内容视图">
      {guide && <button type="button" className="filter" aria-pressed={active.id === 'guide'} onClick={() => setSelected('guide')}>导读</button>}
      <button type="button" className="filter" aria-pressed={active.id === 'original'} onClick={() => setSelected('original')}>原文</button>
      {firstDraft && <button type="button" className="filter" aria-pressed={Boolean(activeDraft)}
        onClick={() => setSelected(firstDraft.key)}>候选卡 · {pending.length}</button>}
      {firstCard && <button type="button" className="filter" aria-pressed={Boolean(activeCard)}
        onClick={() => setSelected(`card-${firstCard.id}`)}>已保存 · {related.length}</button>}
    </div>
    {error && <Feedback tone="error">{error}</Feedback>}
    <div className="source-stack-body grow" ref={body} key={readingKey}
      onScroll={event => readingPositions.current.set(readingKey, event.currentTarget.scrollTop)}>
      {relatedError && <Feedback tone="error" title="关联知识卡读取失败">{relatedError}</Feedback>}
      {active.content}
      {source.disposition === 'wiki_card' && !drafts.length && !firstCard &&
        <p className="small muted">本次没有生成候选卡，已保留原始资料。可到后台任务查看详情。</p>}
    </div>
    <footer className="source-next">
      {activeDraft ? <>
        <button type="button" className="source-minor" disabled={busy !== null}
          onClick={() => setEditingDraft(editing ? null : activeDraft.key)}>
          {editing ? '预览修改' : '编辑这张卡'}
        </button>
        {nextDraft && nextDraft !== activeDraft && <button type="button" className="source-minor" disabled={busy !== null}
          onClick={() => setSelected(nextDraft.key)}>下一张</button>}
        <button type="button" className="btn green" disabled={busy !== null}
          onClick={() => void saveDrafts([activeDraft])}>
          <Icon name="plus" />{busy === 'drafts' ? '正在保存…' : '保存此卡'}
        </button>
      </> : activeCard ? <>
        {firstDraft && <button type="button" className="source-minor" onClick={() => setSelected(firstDraft.key)}>继续选卡</button>}
        <Link className="btn green" to={`/wiki/cards/${activeCard.id}`}>查看已保存知识卡<Icon name="arrow" /></Link>
      </> : <>
        {guide && <button type="button" className="source-minor" onClick={() => setSelected(active.id === 'guide' ? 'original' : 'guide')}>
          <Icon name="wiki" />{active.id === 'guide' ? '核对原文' : '返回导读'}
        </button>}
        {firstDraft ? <button type="button" className="btn green" onClick={() => setSelected(firstDraft.key)}>
          查看 {pending.length} 张候选卡<Icon name="arrow" />
        </button> : firstCard && <button type="button" className="btn green" onClick={() => setSelected(`card-${firstCard.id}`)}>
          查看已保存知识卡<Icon name="arrow" />
        </button>}
      </>}
    </footer>
  </>
  return <CardStack pages={pages} selected={active.id} onSelect={setSelected} paginator />
}
