import { useState, type ReactElement, type ReactNode } from 'react'
import { Link } from 'react-router'
import type { ClientSourceItem, ZhizhiApiClient } from '@zhizhi/client-core'
import type { SourceDisposition, WikiCardDetail, WikiCardDraftItem } from '@zhizhi/contracts'
import { DispositionField } from './SourceImportDialog.tsx'
import { MarkdownPreview, SourceImage } from './MarkdownPreview.tsx'
import { Feedback, GlassPanel, PillButton, SegmentTab, StatusTag, TextButton, TextField } from '../ui/index.tsx'
import { errorMessage, formatDate } from '../../format.ts'

type PreviewTab = 'preview' | 'edit' | 'drafts' | 'metadata'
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
  return [{ key: `${source.id}-source`, title: source.title, bodyMarkdown: source.standardMarkdown, selected: true }]
}

export function SourceWorkbench({ source, api, token, onUpdated, onSaved, savedCardIds, onDraftSaved }: {
  readonly source: ClientSourceItem
  readonly api: ZhizhiApiClient
  readonly token: string
  readonly onUpdated: (source: ClientSourceItem) => void
  readonly onSaved: (message: ReactNode) => void
  readonly savedCardIds: ReadonlyMap<string, WikiCardDetail['id']>
  readonly onDraftSaved: (key: string, cardId: WikiCardDetail['id']) => void
}): ReactElement {
  const [tab, setTab] = useState<PreviewTab>('preview')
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
  const selectedDrafts = drafts.filter(draft => draft.selected && !savedCards.has(draft.key))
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
      setDrafts(items => items.map(item => ({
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
            excerpt: draft.excerpt ?? draft.bodyMarkdown.slice(0, 240),
          }],
          ...(todoId ? { todoId } : {}),
          ...(draft.sourceDraftId ? { sourceDraftId: draft.sourceDraftId } : {}),
        })
        todoId = undefined
        savedCardId = card.id
        onDraftSaved(draft.key, card.id)
        savedCount += 1
      }
    } catch (reason) {
      setError(`已保存 ${savedCount} 张，本次保存已停止。${errorMessage(reason)}`)
    } finally {
      setBusy(null)
      if (savedCardId) onSaved(<span>已保存 {savedCount} 张知识卡 · <Link to={`/wiki/cards/${savedCardId}`}>查看已保存知识卡</Link></span>)
    }
  }

  return <GlassPanel className="zz-stack zz-source-detail">
    <div className="zz-row zz-spread">
      <StatusTag status="review">已就绪</StatusTag>
      {originUrl && <a className="zz-inline-link zz-small" href={originUrl} target="_blank" rel="noreferrer">查看原始来源</a>}
    </div>
    <h2>{source.title}</h2>
    <p className="zz-small zz-muted">{origin.label} · {formatDate(source.createdAt)}</p>
    {error && <Feedback tone="error">{error}</Feedback>}
    <SegmentTab label="来源内容视图" active={tab} onChange={setTab} items={[
      { id: 'preview', label: '渲染预览' },
      { id: 'edit', label: 'Markdown 编辑' },
      { id: 'drafts', label: `候选知识卡（${drafts.length}）` },
      { id: 'metadata', label: '原始元数据' },
    ]}>
      {tab === 'preview' && <MarkdownPreview markdown={markdown} token={token} api={api} />}
      {tab === 'edit' && <form className="zz-stack" onSubmit={(event) => { event.preventDefault(); void saveSource() }}>
        <TextField label="来源标题" value={title} required maxLength={200} disabled={busy !== null}
          onChange={event => setTitle(event.target.value)} />
        <DispositionField value={disposition} onChange={setDisposition} disabled={busy !== null} />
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
      </form>}
      {tab === 'drafts' && <div className="zz-stack">
        <div className="zz-row zz-spread">
          <label className="zz-check zz-small"><input type="checkbox" disabled={busy !== null}
            checked={selectedDrafts.length > 0 && selectedDrafts.length === drafts.filter(draft => !savedCards.has(draft.key)).length}
            onChange={event => setDrafts(items => items.map(item => ({ ...item, selected: event.target.checked })))} />全选待保存草稿</label>
          <PillButton disabled={busy !== null || selectedDrafts.length === 0}
            loadingLabel={busy === 'drafts' ? '正在保存…' : undefined} onClick={() => void saveDrafts(selectedDrafts)}>
            保存已选（{selectedDrafts.length} 张）
          </PillButton>
        </div>
        {drafts.map(draft => <article key={draft.key} className="zz-unit zz-stack">
          <div className="zz-row zz-spread">
            <label className="zz-check"><input type="checkbox" checked={draft.selected && !savedCards.has(draft.key)}
              disabled={busy !== null || savedCards.has(draft.key)}
              onChange={event => editDraft(draft.key, { selected: event.target.checked })} /><strong>{draft.title}</strong></label>
            {savedCards.has(draft.key) && <StatusTag status="learned">已保存</StatusTag>}
          </div>
          {draft.appendTarget && <Link className="zz-inline-link zz-small" to={`/wiki/cards/${draft.appendTarget}`}>建议补入已有卡</Link>}
          <details className="zz-stack">
            <summary className="zz-small">预览与编辑</summary>
            <div className="zz-stack">
              <TextField label="知识卡标题" value={draft.title} disabled={busy !== null || savedCards.has(draft.key)}
                onChange={event => editDraft(draft.key, { title: event.target.value })} />
              <label className="zz-field">知识卡正文
                <textarea className="zz-field-control zz-editor" value={draft.bodyMarkdown}
                  disabled={busy !== null || savedCards.has(draft.key)}
                  onChange={event => editDraft(draft.key, { bodyMarkdown: event.target.value })} />
              </label>
              <MarkdownPreview markdown={draft.bodyMarkdown} token={token} api={api} />
            </div>
          </details>
          <div>{savedCards.has(draft.key)
            ? <Link className="zz-inline-link" to={`/wiki/cards/${savedCards.get(draft.key)}`}>查看已保存知识卡</Link>
            : <PillButton variant="accent" disabled={busy !== null} onClick={() => void saveDrafts([draft])}>保存此卡</PillButton>}
          </div>
        </article>)}
      </div>}
      {tab === 'metadata' && <pre className="zz-code">{JSON.stringify({
        sourceId: source.id,
        pluginId: source.pluginId,
        disposition: source.disposition,
        contentHash: source.contentHash,
        createdAt: source.createdAt,
        updatedAt: source.updatedAt,
        frontmatter: source.frontmatterJson,
      }, null, 2)}</pre>}
    </SegmentTab>
  </GlassPanel>
}
