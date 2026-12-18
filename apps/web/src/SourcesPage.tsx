import { useCallback, useEffect, useState, type ReactElement, type ReactNode } from 'react'
import { Link, useSearchParams } from 'react-router'
import { classifySource, type AuthSession, type ClientJobItem, type ClientSourceItem, type IngestSourceResponse, type ZhizhiApiClient } from '@zhizhi/client-core'
import type { WikiCardDetail } from '@zhizhi/contracts'
import { SourceImportDialog } from './components/business/SourceImportDialog.tsx'
import { SourceWorkbench } from './components/business/SourceWorkbench.tsx'
import { isActiveJob, JobProgress, JobStatus, jobTitle } from './components/business/TaskCenter.tsx'
import { Feedback, Toast } from './components/ui/index.tsx'
import { errorMessage, formatDate } from './format.ts'

const filters = [
  { id: 'all', label: '全部来源' },
  { id: 'links', label: '视频与链接' },
  { id: 'files', label: '本地文档' },
  { id: 'drafts', label: '待确认草稿' },
] as const

function sourceTypeLabel(source: ClientSourceItem): string {
  if (source.pluginId === 'bilibili') return 'B 站'
  if (source.pluginId === 'douyin') return '抖音'
  if (source.sourceType === 'local_file') return '本地文档'
  if (source.sourceType === 'chat_excerpt') return '文字摘录'
  return source.sourceType === 'video_note' ? '视频' : '网页'
}

export function SourcesScenePage({ api, session, jobs, onJobsChanged }: {
  readonly api: ZhizhiApiClient
  readonly session: AuthSession | null
  readonly jobs: readonly ClientJobItem[]
  readonly onJobsChanged: () => void
}): ReactElement {
  const [sources, setSources] = useState<ClientSourceItem[]>([])
  const [searchParams, setParams] = useSearchParams()
  const selectedId = searchParams.get('source')
  const filter = filters.find(item => item.id === searchParams.get('filter'))?.id ?? 'all'
  const [importMode, setImportMode] = useState<'link' | 'file' | null>(null)
  const [input, setInput] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [importError, setImportError] = useState<string | null>(null)
  const [loading, setLoading] = useState(Boolean(session))
  const [error, setError] = useState<string | null>(null)
  const [submitted, setSubmitted] = useState<IngestSourceResponse | null>(null)
  const [toast, setToast] = useState<ReactNode>(null)
  const [refreshVersion, setRefreshVersion] = useState(0)
  const [savedCardIds, setSavedCardIds] = useState<ReadonlyMap<string, WikiCardDetail['id']>>(new Map())
  const token = session?.accessToken
  // 导读或制卡失败时服务端仍会保留已采集的原文。
  const finishedJobs = jobs.filter(job => job.jobType === 'ingest_sub_loop' && !isActiveJob(job.status))
    .map(job => `${job.id}-${job.status}-${job.attempts}`).sort().join('|')
  const visibleSources = sources.filter((source) => {
    if (filter === 'links') return source.sourceType === 'video_note' || source.sourceType === 'web_article'
    if (filter === 'files') return source.sourceType === 'local_file'
    if (filter === 'drafts') {
      if (source.disposition !== 'wiki_card') return false
      const drafts = source.frontmatterJson.wikiCardDrafts
      return drafts?.length
        ? drafts.some(draft => !draft.savedCardId && !savedCardIds.has(draft.draftId))
        : false
    }
    return true
  })
  const selected = selectedId ? sources.find(source => source.id === selectedId) : visibleSources[0]
  const receipt = submitted && jobs.find(job => job.id === submitted.jobId)
  const unfinishedJobs = jobs.filter(job => job.jobType === 'ingest_sub_loop' && isActiveJob(job.status)).filter((job) => {
    if (filter === 'drafts') return job.payload['disposition'] === 'wiki_card'
    if (filter === 'files') return job.payload['pluginId'] === 'document'
    if (filter === 'links') return job.payload['pluginId'] !== 'document' && job.payload['pluginId'] !== 'pasted-text'
    return true
  })
  const dismissToast = useCallback(() => setToast(null), [])

  useEffect(() => {
    if (!token) return
    let active = true
    void api.listSources(token).then((items) => {
      if (active) {
        setSources(items)
        setError(null)
      }
    }).catch((reason: unknown) => {
      if (active) setError(errorMessage(reason))
    }).finally(() => {
      if (active) setLoading(false)
    })
    return () => { active = false }
  }, [api, token, finishedJobs, refreshVersion])

  function imported(response: IngestSourceResponse): void {
    setSubmitted(response)
    setImportError(null)
    setInput('')
    setToast('资料已提交，可在后台任务中查看进度')
    onJobsChanged()
    setRefreshVersion(value => value + 1)
  }

  async function quickImport(): Promise<void> {
    if (!token || submitting) return
    if (!input.trim()) {
      setImportMode('link')
      return
    }
    setSubmitting(true)
    setImportError(null)
    try {
      imported(await api.ingestSource(token, { ...classifySource(input), disposition: 'wiki_card' }))
    } catch (reason) {
      setImportError(errorMessage(reason))
    } finally {
      setSubmitting(false)
    }
  }

  const filterParams = filter === 'all' ? {} : { filter }
  const tasksParams = new URLSearchParams(searchParams)
  tasksParams.set('view', 'jobs')
  const tasksUrl = `/sources?${tasksParams.toString()}`
  return <div className="source-page stack grow" data-reading={selectedId ? '' : undefined}>
    <div className="row-between source-toolbar">
      <nav className="tabs" aria-label="知识来源分类">
        {filters.map(item => <button type="button" key={item.id} className="tab"
          aria-current={filter === item.id ? 'page' : undefined}
          onClick={() => setParams(item.id === 'all' ? {} : { filter: item.id })}>{item.label}</button>)}
        <Link to={tasksUrl} className="tab">后台任务</Link>
      </nav>
      {!selectedId && <select className="btn compact source-mobile-filter" aria-label="知识来源分类" value={filter}
        onChange={event => setParams(event.target.value === 'all' ? {} : { filter: event.target.value })}>
        {filters.map(item => <option key={item.id} value={item.id}>{item.label}</option>)}
      </select>}
      {selectedId && <button type="button" className="btn source-back" onClick={() => setParams(filterParams)}>← 返回来源列表</button>}
      {session && <button type="button" className="btn compact" disabled={loading} onClick={() => {
        setLoading(true)
        setRefreshVersion(value => value + 1)
        onJobsChanged()
      }}>{loading ? '正在读取…' : '刷新数据'}</button>}
    </div>
    {error && <Feedback tone="error">{error}</Feedback>}
    {submitted && (!receipt || isActiveJob(receipt.status)) &&
      <Feedback title="导入进度">{submitted.preflight.warningMessage ?? '已提交，正在整理资料…'}</Feedback>}
    {receipt?.status === 'succeeded' && receipt.result?.sourceId && receipt.result.sourceId !== selectedId &&
      <Feedback tone="success"><Link className="zz-inline-link" to={`/sources?source=${receipt.result.sourceId}`}>整理完成，查看结果</Link></Feedback>}
    {receipt?.status === 'cancelled' && <Feedback>本次整理已取消。<Link className="zz-inline-link" to={tasksUrl}>查看后台任务</Link></Feedback>}
    {receipt?.status === 'failed' && <Feedback tone="error">{receipt.errorText ?? '导入失败。'}
      <Link className="zz-inline-link" to={tasksUrl}>查看后台任务</Link></Feedback>}
    <div className="workspace-grid">
      <section className="glass stack source-list-panel">
        <div className="row-between"><h2>知识来源</h2>{session && <span className="caption muted">{visibleSources.length} 份资料</span>}</div>
        <div className="stack grow source-directory">
          {unfinishedJobs.map(job => <Link to={tasksUrl} className="list-button" key={job.id}>
            <JobStatus status={job.status} /><h3>{jobTitle(job)}</h3><JobProgress job={job} />
          </Link>)}
          {visibleSources.map((source) => {
            const drafts = source.frontmatterJson.wikiCardDrafts?.filter(draft => !draft.savedCardId && !savedCardIds.has(draft.draftId))
            return <button type="button" key={source.id} className={selected?.id === source.id ? 'list-button selected' : 'list-button'}
              aria-pressed={selected?.id === source.id} onClick={() => setParams({ ...filterParams, source: source.id })}>
              <span className="wrap"><span className="tag">{sourceTypeLabel(source)}</span>
                {source.frontmatterJson.readingGuide && <span className="caption muted">含导读</span>}
                {drafts?.length ? <span className="caption muted">{drafts.length} 张待确认</span> : null}
              </span>
              <h3>{source.title}</h3>
              <span className="caption muted">{source.frontmatterJson.assets.length > 0 && `${source.frontmatterJson.assets.length} 张配图 · `}{formatDate(source.createdAt)}</span>
            </button>
          })}
          {!visibleSources.length && !unfinishedJobs.length && <div className="empty grow source-empty">
            <span className="empty-symbol" aria-hidden="true">◌</span>
            {!session ? <p>请先<Link className="zz-inline-link" to="/settings">登录账号</Link>，再导入和查看个人资料。</p>
              : <p>{loading ? '正在读取资料…' : filter === 'all' ? '粘贴链接、文字或上传文档，开始整理第一份资料。' : '当前筛选下暂无来源。'}</p>}
          </div>}
        </div>
      </section>
      {selected && token ? <SourceWorkbench key={selected.id + selected.frontmatterJson.parseTrace.parsedAt}
        source={selected} api={api} token={token} refresh={refreshVersion}
        onUpdated={updated => setSources(items => items.map(item => item.id === updated.id ? updated : item))}
        savedCardIds={savedCardIds} onDraftSaved={(key, cardId) => {
          if (!selectedId && filter === 'drafts') setParams({ ...filterParams, source: selected.id }, { replace: true })
          setSavedCardIds(ids => new Map([...ids, [key, cardId]]))
          setSources(items => items.map((item) => {
            if (item.id !== selected.id) return item
            const { todoId: _todoId, ...promoted } = item
            return {
              ...promoted,
              frontmatterJson: {
                ...promoted.frontmatterJson,
                ...(promoted.frontmatterJson.wikiCardDrafts ? {
                  wikiCardDrafts: promoted.frontmatterJson.wikiCardDrafts.map(draft => draft.draftId === key
                    ? { ...draft, savedCardId: cardId } : draft),
                } : {}),
              },
            }
          }))
        }}
        onSaved={setToast} />
        : <section className="card-stack" aria-label="资料详情">
          <div className="glass stack grow"><div className="empty grow source-empty">
            <span className="empty-symbol" aria-hidden="true">◌</span>
            <p>{loading ? '正在读取资料…' : selectedId ? '找不到这份资料。' : '选择一份资料，阅读导读、核对原文和挑选知识卡。'}</p>
          </div></div>
        </section>}
    </div>
    <section className="glass import-zone" aria-label="导入资料">
      <button type="button" className="import-icon" aria-label="打开导入面板" title="打开导入面板" disabled={!token || submitting} onClick={() => setImportMode('link')}>
        <svg width="20" height="20" viewBox="0 0 24 24" aria-hidden="true">
          <path d="M12 15V4m0 0L8 8m4-4 4 4M5 15v3a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-3"/>
        </svg>
      </button>
      <form className="composer" onSubmit={(event) => {
        event.preventDefault()
        void quickImport()
      }}>
        <textarea rows={1} aria-label="分享链接、口令或正文" placeholder="粘贴抖音、B 站分享口令、网页链接或正文…"
          value={input} maxLength={100_000} disabled={!token || submitting} onChange={event => setInput(event.target.value)} />
        {token ? <>
          <button type="button" className="btn compact" disabled={submitting} onClick={() => setImportMode(input.trim() ? 'link' : 'file')}>
            {input.trim() ? '导入选项' : '上传文档'}
          </button>
          <button type="submit" className="btn dark compact" disabled={submitting}>{submitting ? '提交中…' : '导入资料'}</button>
        </> : <Link className="btn dark compact" to="/settings">登录后导入</Link>}
      </form>
    </section>
    {importError && <Feedback tone="error">{importError}</Feedback>}
    {importMode && token && <SourceImportDialog api={api} token={token} initialMode={importMode} initialText={input}
      onClose={() => setImportMode(null)} onImported={imported} />}
    {toast && <Toast message={toast} dismiss={dismissToast} />}
  </div>
}
