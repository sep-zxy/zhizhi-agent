import { useEffect, useLayoutEffect, useRef, useState, type ReactElement, type ReactNode } from 'react'
import { Link } from 'react-router'
import type { ClientSourceItem, ZhizhiApiClient } from '@zhizhi/client-core'
import { WIKI_CARD_HARD_MAX_CHARS, type SourceDisposition, type WikiCardDetail, type WikiCardDraftItem, type WikiCardSummary } from '@zhizhi/contracts'
import { DispositionField } from './SourceImportDialog.tsx'
import { MarkdownPreview, SourceImage } from './MarkdownPreview.tsx'
import { Dialog, Feedback, Icon, PillButton, StatusTag, TextButton, TextField } from '../ui/index.tsx'
import { errorMessage, formatDate } from '../../format.ts'
import { MeadowHero } from '../../Meadow.tsx'
import { MeadowSelect } from '../../MeadowSelect.tsx'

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
  const nextSection = markdown.indexOf('\n## ')
  const foldInfo = /^## 视频基本信息\s*\n/.test(markdown) && nextSection > 0
  const content = foldInfo ? markdown.slice(nextSection + 1) : markdown
  return <>
    <div className="guide-tools">
      {foldInfo && <details>
        <summary>视频信息</summary>
        <MarkdownPreview markdown={markdown.slice(0, nextSection)} token={token} api={api} />
      </details>}
    </div>
    <div className="guide-chapters"><MarkdownPreview markdown={content} token={token} api={api} /></div>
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

export function SourceWorkbench({ back, source, api, token, onUpdated, onSaved, savedCardIds, onDraftSaved, refresh = 0 }: {
  readonly back: ReactNode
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
  const [selected, setSelected] = useState<'guide' | 'original'>(guide ? 'guide' : 'original')
  const [editingDraft, setEditingDraft] = useState<string | null>(null)
  const [panel, setPanel] = useState<'more' | 'details' | 'edit' | 'drafts' | 'saved' | null>(null)
  const [expanded, setExpanded] = useState<WikiCardSummary['id'] | null>(null)
  const readingPositions = useRef(new Map<string, number>())
  const article = useRef<HTMLElement>(null)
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
      if (!updated.frontmatterJson.readingGuide) setSelected('original')
      setPanel(null)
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
      if (savedCardId && savedCount === items.length) {
        setPanel(null)
        setEditingDraft(null)
        onSaved(<span className="source-saved">已保存 {savedCount} 张知识卡 · <Link to={`/wiki/cards/${savedCardId}`}>查看已保存知识卡</Link></span>)
      }
    }
  }

  const heading = guide?.match(/^# ([^\n]+)\n+/)
  const repeatedHeading = `# ${source.title}\n`
  const original = source.standardMarkdown.startsWith(repeatedHeading)
    ? source.standardMarkdown.slice(repeatedHeading.length) : source.standardMarkdown
  const readingGuide = Boolean(guide) && selected === 'guide'
  const [chapters, setChapters] = useState<string[]>([])
  useLayoutEffect(() => {
    const headings = article.current?.querySelectorAll<HTMLHeadingElement>('.guide-chapters h2')
    if (readingGuide && headings) setChapters(Array.from(headings, h => h.innerText))
  }, [guide, readingGuide])
  const canPick = pending.length > 0
  const showSaved = related.length > 0

  function changeTab(tab: 'guide' | 'original') {
    if (tab === selected) return
    readingPositions.current.set(selected, window.scrollY)
    setSelected(tab)
  }

  useLayoutEffect(() => {
    if (readingPositions.current.size === 0) return
    const top = article.current?.getBoundingClientRect().top
    const start = top !== undefined ? Math.max(0, top + window.scrollY - 70) : 0
    window.scrollTo(0, readingPositions.current.get(selected) ?? Math.min(window.scrollY, start))
  }, [selected])

  function openPanel(next: typeof panel) {
    if (busy) return
    setError(null)
    setEditingDraft(null)
    setPanel(next)
  }

  const dialogs = {
    more: '更多操作', details: '来源详情', edit: '编辑来源与配图',
    drafts: '把想留下的存成卡', saved: '来自这份资料的知识卡',
  }

  return <>
    <MeadowHero variant="read" title={source.title}
      meta={<span className="source-meta"><Icon name={source.sourceType === 'video_note' ? 'video' : 'file'} />
        <span>{origin.label}</span><time dateTime={source.createdAt}>{formatDate(source.createdAt)}</time></span>}
      actions={<div className="source-heading-actions">
        {back}
        <button className="archive-icon" type="button" aria-label="更多" title="更多" onClick={() => openPanel('more')}>
          <svg viewBox="0 0 24 24" width="24" height="24" fill="currentColor" aria-hidden="true">
            {[5, 12, 19].map(x => <circle key={x} cx={x} cy="12" r="1.9"/>)}
          </svg>
          {changed && <span className="source-changed" title="有未保存的修改" />}
        </button>
      </div>} />
    <section className="source-reading">
      <div className="source-tools" role="group" aria-label="来源内容视图">
        {guide && <button type="button" aria-pressed={readingGuide} onClick={() => changeTab('guide')}>导读</button>}
        <button type="button" aria-pressed={!readingGuide} onClick={() => changeTab('original')}>原文</button>
        {readingGuide && chapters.length > 1 && <MeadowSelect aria-label="跳转到导读章节" value="" onChange={(event) => {
          const heading = article.current?.querySelectorAll<HTMLHeadingElement>('.guide-chapters h2')[Number(event.currentTarget.value)]
          if (!heading) return
          heading.tabIndex = -1
          heading.focus({ preventScroll: true })
          heading.scrollIntoView({ block: 'start' })
        }}>
          <option value="" disabled>章节</option>
          {chapters.map((title, index) => <option value={index} key={index}>{title}</option>)}
        </MeadowSelect>}
        {canPick && showSaved && <button className="source-related" type="button" onClick={() => openPanel('saved')}>已存 {related.length}</button>}
        {(canPick || showSaved) && <button type="button" className="btn green source-pick"
          onClick={() => openPanel(canPick ? 'drafts' : 'saved')}>
          <Icon name="wiki" />{canPick ? `挑选 ${pending.length} 张卡` : `已保存 ${related.length} 张卡`}
        </button>}
      </div>
      {relatedError && <Feedback tone="error" title="关联知识卡读取失败">{relatedError}</Feedback>}
      <article className="source-prose" key={selected} ref={article}>
        {readingGuide && guide ? <>
          <ReadingGuide markdown={heading ? guide.slice(heading[0].length) : guide} token={token} api={api} />
          <p className="source-postscript">导读由 AI 生成，重要内容请核对原文。</p>
        </> : <>
          {!guide && source.disposition === 'wiki_card' && <p className="small muted">
            暂无 AI 导读，以下为原文。<Link className="zz-inline-link" to="/settings">检查模型设置</Link>
          </p>}
          <MarkdownPreview markdown={original} token={token} api={api} />
        </>}
        {source.disposition === 'wiki_card' && !drafts.length && !showSaved &&
          <p className="small muted">本次没有生成候选卡，已保留原始资料。可到后台任务查看详情。</p>}
      </article>
    </section>
    {panel && <Dialog key={panel} open title={dialogs[panel]} onClose={() => openPanel(null)}>
      {panel === 'more' && <div className="source-menu">
        {originUrl && <a href={originUrl} target="_blank" rel="noreferrer">查看原始来源 ↗</a>}
        <button type="button" onClick={() => openPanel('details')}>查看来源详情</button>
        <button type="button" onClick={() => openPanel('edit')}>{changed ? '继续编辑 · 有未保存的修改' : '编辑来源与配图'}</button>
      </div>}
      {panel === 'details' && <div className="zz-stack">
        <strong>{source.title}</strong>
        <p>{origin.label} · {formatDate(source.createdAt)}</p>
        <details>
          <summary>技术信息</summary>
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
      </div>}
      {panel === 'edit' && <div className="source-edit">
        {error && <Feedback tone="error">{error}</Feedback>}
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
      </div>}
      {panel === 'saved' && <div className="source-saved-list">
        {related.map(card => <section className="source-choice" key={card.id}>
          <div className="source-choice-heading">
            <button type="button" className="source-expand" aria-expanded={expanded === card.id}
              onClick={() => setExpanded(expanded === card.id ? null : card.id)}>{card.title}</button>
            <Link className="source-minor" to={`/wiki/cards/${card.id}`}>打开<Icon name="arrow" /></Link>
          </div>
          {expanded === card.id && <SavedCard api={api} token={token} card={card} />}
        </section>)}
      </div>}
      {panel === 'drafts' && <div className="source-picker">
        {pending.map(draft => <section className="source-choice" key={draft.key}>
          <div className="source-choice-heading">
            <label><input type="checkbox" checked={draft.selected} disabled={busy !== null}
              onChange={event => editDraft(draft.key, { selected: event.target.checked })} />
            {draft.title || '未命名知识卡'}</label>
            <button type="button" className="source-minor" disabled={busy !== null}
              onClick={() => setEditingDraft(editingDraft === draft.key ? null : draft.key)}>
              {editingDraft === draft.key ? '预览修改' : '编辑'}
            </button>
          </div>
          {editingDraft === draft.key ? <div className="zz-stack">
            <TextField label="知识卡标题" value={draft.title} disabled={busy !== null} maxLength={200}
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
        </section>)}
        <div className="source-save">
          {error && <Feedback tone="error">{error}</Feedback>}
          {pending.length > 1 && <label className="zz-check">
            <input type="checkbox" disabled={busy !== null} checked={selectedDrafts.length === pending.length}
              onChange={event => setDrafts(items => items.map(item => ({ ...item, selected: event.target.checked })))} />
            全选
          </label>}
          <PillButton variant="accent" disabled={!selectedDrafts.length || busy !== null}
            loadingLabel={busy === 'drafts' ? '正在保存…' : undefined} onClick={() => void saveDrafts(selectedDrafts)}>
            {selectedDrafts.length ? `保存 ${selectedDrafts.length} 张卡` : '请选择知识卡'}
          </PillButton>
        </div>
      </div>}
    </Dialog>}
  </>
}
