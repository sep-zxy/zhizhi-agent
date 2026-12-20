import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactElement, type ReactNode } from 'react'
import { Link, useNavigate, useSearchParams } from 'react-router'
import {
  classifySource, type AuthSession, type ClientJobItem, type ClientSourceItem, type ClientSourceSummary,
  type IngestSourceResponse, type ZhizhiApiClient,
} from '@zhizhi/client-core'
import type { WikiCardDetail } from '@zhizhi/contracts'
import { SourceImportDialog } from './components/business/SourceImportDialog.tsx'
import { SourceWorkbench } from './components/business/SourceWorkbench.tsx'
import { SourceImage } from './components/business/MarkdownPreview.tsx'
import { isActiveJob, JobProgress, JobStatus, jobTitle } from './components/business/TaskCenter.tsx'
import { PageJump } from './components/ui/PageJump.tsx'
import { Feedback, Icon, Toast } from './components/ui/index.tsx'
import { errorMessage, formatDate } from './format.ts'
import { MeadowHero, SourceStamp } from './Meadow.tsx'
import { MeadowSelect } from './MeadowSelect.tsx'
import { localDemo } from './environment.ts'

const filters = [
  { id: 'all', label: '全部' },
  { id: 'drafts', label: '待选卡' },
  { id: 'videos', label: '视频' },
  { id: 'articles', label: '网页' },
  { id: 'files', label: '文档' },
  { id: 'excerpts', label: '摘录' },
] as const
const sorts = [
  { id: 'newest', label: '最新收集' },
  { id: 'oldest', label: '最早收集' },
  { id: 'updated', label: '最近更新' },
] as const
const pageSize = 24
type Archive = Awaited<ReturnType<ZhizhiApiClient['listSourceSummaries']>>
const icons = {
  list: 'M8 5h13M8 12h13M8 19h13M3 5h.1M3 12h.1M3 19h.1',
  clear: 'M6 6l12 12M6 18L18 6',
  grid: 'M3 3h7v7H3zM14 3h7v7h-7zM3 14h7v7H3zM14 14h7v7h-7z',
  refresh: 'M20 9a8.2 8.2 0 1 0-.8 8M20 4v5h-5',
  sort: 'M4 6h10M4 12h7M4 18h4m10-14v16m-4-4 4 4 4-4',
  cards: 'M7 4h13v14H7zM3 8v13h13',
  paste: 'M8 5H5a1 1 0 0 0-1 1v14a1 1 0 0 0 1 1h14a1 1 0 0 0 1-1V6a1 1 0 0 0-1-1h-3M8 3h8v4H8zM8 12h8m-8 4h5',
}

function ArchiveIcon({ name }: { readonly name: keyof typeof icons }) {
  return <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7"
    strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d={icons[name]} /></svg>
}

function sourceTypeLabel(source: ClientSourceSummary): string {
  if (source.pluginId === 'bilibili') return 'B 站'
  if (source.pluginId === 'douyin') return '抖音'
  if (source.sourceType === 'local_file') return '本地文档'
  if (source.sourceType === 'chat_excerpt') return '文字摘录'
  if (source.sourceType === 'git_summary') return 'Git 摘要'
  return source.sourceType === 'video_note' ? '视频' : '网页'
}

function highlight(value: string, query: string): ReactNode {
  const term = query.trim()
  if (!term) return value
  const index = value.toLowerCase().indexOf(term.toLowerCase())
  if (index < 0) return value
  const end = index + term.length
  return <>{value.slice(0, index)}<mark>{value.slice(index, end)}</mark>{value.slice(end)}</>
}

function SourceEntry({ source, api, token, updated, query, url, remember, review }: {
  readonly url: string
  readonly remember: () => void
  readonly review: () => void
  readonly source: ClientSourceSummary
  readonly api: ZhizhiApiClient
  readonly token: string
  readonly updated: boolean
  readonly query: string
}) {
  const stamp = updated ? source.updatedAt : source.createdAt
  const type = source.sourceType
  const kind = source.pluginId === 'bilibili' ? 'bili'
    : type === 'video_note' ? 'video' : type === 'web_article' ? 'article' : type === 'chat_excerpt' ? 'text' : 'file'
  const date = new Date(stamp)
  const now = new Date()
  const age = (Date.UTC(now.getFullYear(), now.getMonth(), now.getDate())
    - Date.UTC(date.getFullYear(), date.getMonth(), date.getDate())) / 86_400_000
  const time = date.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false })
  const summary = source.summary
  const match = query.trim() && summary ? summary.toLowerCase().indexOf(query.trim().toLowerCase()) : -1
  const excerpt = match > 12 ? '…' + summary?.slice(match - 12)
    : match === -1 ? summary?.split(/(?<=[。！？])/u, 1)[0] : summary
  return <>
    <span className="archive-art" title={sourceTypeLabel(source)}>
      {source.thumbnailUrl
        ? <SourceImage api={api} token={token} src={source.thumbnailUrl} alt="来源配图" />
        : <SourceStamp kind={kind} />}
    </span>
    <span className="archive-copy">
      <strong><Link className="archive-title" id={`source-${source.id}`} to={url} title={source.title}
        onClick={(event) => {
          if (!event.ctrlKey && !event.metaKey && !event.shiftKey && !event.altKey) remember()
        }}>{highlight(source.title, query)}</Link></strong>
      {excerpt && <span className="archive-excerpt">{highlight(excerpt, query)}</span>}
    </span>
    {source.pendingCount > 0 && <button type="button" className="archive-pending" onClick={review}
      aria-label={`挑选《${source.title}》的 ${source.pendingCount} 张候选卡`} aria-haspopup="dialog">
      <span><ArchiveIcon name="cards" />选卡<b>{source.pendingCount}</b></span>
    </button>}
    {!source.pendingCount && source.disposition === 'todo_queue' && <span className="archive-todo">待学</span>}
    <time className="archive-date" dateTime={stamp} title={formatDate(stamp)}>
      <span>{sourceTypeLabel(source)} · </span>{age === 0 || age === 1 ? `${age ? '昨天' : '今天'} ${time}` : date.toLocaleDateString('zh-CN', {
        ...(date.getFullYear() !== now.getFullYear() ? { year: 'numeric' } : {}), month: 'short', day: 'numeric',
      })}
    </time>
    <Icon name="arrow" />
  </>
}

function SourceReader({ api, token, sourceId, back, onSaved, savedCardIds, onDraftSaved, review }: {
  readonly review: boolean
  readonly api: ZhizhiApiClient
  readonly token: string
  readonly back: ReactNode
  readonly sourceId: string
  readonly onSaved: (message: ReactNode) => void
  readonly savedCardIds: ReadonlyMap<string, WikiCardDetail['id']>
  readonly onDraftSaved: (key: string, cardId: WikiCardDetail['id']) => void
}) {
  const [source, setSource] = useState<ClientSourceItem>()
  const [error, setError] = useState('')
  const [retry, setRetry] = useState(0)
  useEffect(() => {
    let active = true
    void api.getSource(token, sourceId).then((item) => {
      if (active) setSource(item)
    }).catch((reason: unknown) => {
      if (active) setError(errorMessage(reason))
    })
    return () => { active = false }
  }, [api, token, sourceId, retry])

  if (error || !source) return <div className="meadow-wrap">
    {back}
    {error ? <Feedback tone="error">{error}<button type="button" className="source-minor" onClick={() => {
      setError('')
      setRetry(value => value + 1)
    }}>重新读取</button></Feedback> : <p role="status" className="muted">正在读取资料…</p>}
  </div>
  return <SourceWorkbench initialReview={review} back={back} source={source} api={api} token={token}
    onUpdated={setSource} savedCardIds={savedCardIds}
    onDraftSaved={(key, cardId) => {
      onDraftSaved(key, cardId)
      setSource((item) => {
        if (!item) return item
        const { todoId: _todoId, ...promoted } = item
        const drafts = promoted.frontmatterJson.wikiCardDrafts
        return {
          ...promoted,
          frontmatterJson: {
            ...promoted.frontmatterJson,
            ...(drafts ? { wikiCardDrafts: drafts.map(draft => draft.draftId === key ? { ...draft, savedCardId: cardId } : draft) } : {}),
          },
        }
      })
    }}
    onSaved={onSaved} />
}

export function SourcesScenePage({ api, session, jobs, onJobsChanged }: {
  readonly api: ZhizhiApiClient
  readonly session: AuthSession | null
  readonly jobs: readonly ClientJobItem[]
  readonly onJobsChanged: () => void
}): ReactElement {
  const [loaded, setLoaded] = useState<{ key: string; result: Archive }>()
  const [quickOpen, setQuickOpen] = useState(false)
  const [previousPosition, setPreviousPosition] = useState<{
    top: number
    sourceId: ClientSourceSummary['id']
    review: boolean
  } | null>(null)
  const navigate = useNavigate()
  const quickField = useRef<HTMLTextAreaElement>(null)
  const searchField = useRef<HTMLInputElement>(null)
  const [searchParams, setParams] = useSearchParams()
  const selectedId = searchParams.get('source')
  const filter = filters.find(item => item.id === searchParams.get('filter'))?.id ?? 'all'
  const sort = sorts.find(item => item.id === searchParams.get('sort'))?.id ?? 'newest'
  const query = searchParams.get('q') ?? ''
  const grid = searchParams.get('layout') === 'grid'
  const requested = Number(searchParams.get('page'))
  const page = Number.isInteger(requested) && requested > 0 && requested <= 2_147_483_647 ? requested : 1
  const queryKey = JSON.stringify([filter, page, query, sort])
  const archive = loaded?.key === queryKey ? loaded.result : undefined
  useEffect(() => {
    if (quickOpen) quickField.current?.focus({ preventScroll: true })
  }, [quickOpen])
  const [importMode, setImportMode] = useState<'link' | 'file' | 'text' | null>(null)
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
  const receipt = submitted && jobs.find(job => job.id === submitted.jobId)
  const unfinishedJobs = jobs.filter(job => job.jobType === 'ingest_sub_loop' && isActiveJob(job.status))
  const dismissToast = useCallback(() => setToast(null), [])
  const pages = Math.max(1, Math.ceil((archive?.total ?? 0) / pageSize))
  useEffect(() => {
    function focusSearch(event: KeyboardEvent) {
      if (event.key !== '/' || event.metaKey || event.ctrlKey || event.altKey || document.querySelector('dialog[open]')) return
      if (event.target instanceof HTMLElement && event.target.closest('input, textarea, select, [contenteditable]')) return
      if (searchField.current) {
        event.preventDefault()
        searchField.current.focus()
      }
    }
    window.addEventListener('keydown', focusSearch)
    return () => window.removeEventListener('keydown', focusSearch)
  }, [])

  function updateParams(key: string, value: string, replace = false): void {
    const next = new URLSearchParams(searchParams)
    if (value) next.set(key, value)
    else next.delete(key)
    if (key !== 'page' && key !== 'source' && key !== 'layout') next.delete('page')
    setParams(next, { replace })
    if (key !== 'source') window.scrollTo(0, 0)
  }

  useLayoutEffect(() => {
    if (selectedId) {
      window.scrollTo(0, 0)
    } else if (previousPosition) {
      const { top, sourceId, review } = previousPosition
      const link = document.getElementById(`source-${sourceId}`)
      const focusTarget = review ? link?.closest('.archive-entry')?.querySelector<HTMLButtonElement>('.archive-pending') : link
      const target = focusTarget ?? link
      target?.focus({ preventScroll: true })
      window.scrollTo(0, top)
      setPreviousPosition(null)
    }
  }, [selectedId])

  useEffect(() => {
    if (!token || selectedId) return
    let active = true
    setLoading(true)
    const timer = window.setTimeout(() => {
      void api.listSourceSummaries(token, { q: query.trim(), filter, page, pageSize, sort }).then((result) => {
        if (!active) return
        const lastPage = Math.max(1, Math.ceil(result.total / pageSize))
        if (page > lastPage) {
          updateParams('page', String(lastPage), true)
          return
        }
        setLoaded({ key: queryKey, result })
        setError(null)
      }).catch((reason: unknown) => {
        if (active) setError(errorMessage(reason))
      }).finally(() => {
        if (active) setLoading(false)
      })
    }, query ? 200 : 0)
    return () => {
      active = false
      window.clearTimeout(timer)
    }
  }, [api, token, selectedId, finishedJobs, refreshVersion, filter, page, query, sort, queryKey])

  function imported(response: IngestSourceResponse): void {
    setSubmitted(response)
    setImportError(null)
    setInput('')
    setQuickOpen(false)
    setToast(<span>资料已提交 · <Link className="zz-inline-link" to={tasksUrl}>查看进度</Link></span>)
    onJobsChanged()
    setRefreshVersion(value => value + 1)
  }

  async function quickImport(): Promise<void> {
    if (!token || submitting || !input.trim()) return
    const material = classifySource(input)
    if (localDemo && material.sourceType !== 'chat_excerpt') {
      setImportError('演示环境无法读取链接，请粘贴正文。')
      return
    }
    setSubmitting(true)
    setImportError(null)
    try {
      imported(await api.ingestSource(token, { ...material, disposition: 'wiki_card' }))
    } catch (reason) {
      setImportError(errorMessage(reason))
    } finally {
      setSubmitting(false)
    }
  }

  const tasksParams = new URLSearchParams(searchParams)
  tasksParams.set('view', 'jobs')
  const tasksUrl = `/sources?${tasksParams.toString()}`
  const empty = !token || (!query && filter === 'all' && archive?.total === 0 && !error)
  const capture = <form className="archive-capture" aria-label="快速导入" onSubmit={(event) => {
    event.preventDefault()
    void quickImport()
  }}>
    <textarea ref={quickField} rows={2} onKeyDown={(event) => {
      if (event.key === 'Escape' && !event.nativeEvent.isComposing && !submitting) setQuickOpen(false)
    }} aria-label={localDemo ? '粘贴正文' : '分享链接、口令或正文'}
    placeholder={localDemo ? '演示仅收纯文字，请粘贴正文…' : '粘贴视频分享口令、网页链接或一段正文…'}
    value={input} maxLength={100_000} disabled={!token || submitting} onChange={(event) => {
      setInput(event.target.value)
      setImportError(null)
    }} />
    <div className="row-between">
      <button type="button" className="source-minor" disabled={submitting}
        onClick={() => setImportMode(localDemo ? 'text' : input.trim() ? 'link' : 'file')}>
        <Icon name={localDemo || input.trim() ? 'settings' : 'file'} />{localDemo || input.trim() ? '导入选项' : '上传文档'}
      </button>
      <button type="submit" className="btn green" disabled={submitting || !input.trim()}>
        {submitting ? '提交中…' : '开始整理'}<Icon name="arrow" />
      </button>
    </div>
    {importError && <Feedback tone="error">{importError}</Feedback>}
  </form>

  const back = <button type="button" className="source-back" onClick={() => {
    if (previousPosition?.sourceId === selectedId) void navigate(-1)
    else updateParams('source', '', true)
  }}>
    <Icon name="arrow" />知识来源
  </button>
  if (selectedId) return <div className="source-page source-reader" data-reading="">
    {token ? <SourceReader review={previousPosition?.sourceId === selectedId && previousPosition.review}
      back={back} api={api} token={token} key={selectedId} sourceId={selectedId} onSaved={setToast}
      savedCardIds={savedCardIds} onDraftSaved={(key, id) => setSavedCardIds(ids => new Map([...ids, [key, id]]))} />
      : <div className="meadow-wrap">{back}<Feedback>请先<Link className="zz-inline-link" to="/settings">登录</Link>查看这份资料。</Feedback></div>}
    {toast && <Toast message={toast} dismiss={dismissToast} />}
  </div>

  return <div className="source-page source-library grow">
    <MeadowHero title="知识来源" variant="sources" actions={token && <div className="archive-actions">
      {!empty && <button className="source-minor archive-quick" type="button" aria-label="快速粘贴" title="快速粘贴"
        aria-expanded={quickOpen} disabled={submitting}
        onClick={() => setQuickOpen(value => !value)}><ArchiveIcon name="paste" /><span>快速粘贴</span></button>}
      <button className="btn archive-import" type="button" disabled={submitting} aria-label="导入资料" onClick={() => setImportMode('link')}>
        <Icon name="plus" /><span>收资料</span>
      </button>
    </div>}>
      {token && !empty && <div className="archive-search"><Icon name="search" />
        <input type="search" ref={searchField} placeholder="搜索标题或正文" aria-label="搜索标题或正文" maxLength={500}
          value={query} onChange={event => updateParams('q', event.target.value, true)} />
        {query ? <button type="button" className="archive-icon" aria-label="清空搜索" onClick={() => {
          updateParams('q', '', true)
          searchField.current?.focus()
        }}><ArchiveIcon name="clear" /></button> : <kbd>/</kbd>}
      </div>}
    </MeadowHero>
    <div className="meadow-wrap archive-body">
      {token && quickOpen && !empty && capture}
      {submitted && (!receipt || (isActiveJob(receipt.status) && submitted.preflight.warningMessage)) && <p className="small muted" role="status">
        {submitted.preflight.warningMessage ?? '已提交，正在整理资料…'}
      </p>}
      {receipt?.status === 'succeeded' && receipt.result?.sourceId && <Feedback tone="success">
        <Link className="zz-inline-link" to={`/sources?source=${receipt.result.sourceId}`}>整理完成，查看结果</Link>
      </Feedback>}
      {receipt?.status === 'cancelled' && <Feedback>本次整理已取消。<Link className="zz-inline-link" to={tasksUrl}>查看后台任务</Link></Feedback>}
      {receipt?.status === 'failed' && <Feedback tone="error">{receipt.errorText ?? '导入失败。'}
        <Link className="zz-inline-link" to={tasksUrl}>查看后台任务</Link></Feedback>}
      {unfinishedJobs.length > 0 && <div className="archive-jobs">
        {unfinishedJobs.slice(0, 2).map(job => <Link to={tasksUrl} key={job.id}>
          <JobStatus status={job.status} /><strong>{jobTitle(job)}</strong><JobProgress job={job} />
        </Link>)}
        {unfinishedJobs.length > 2 && <Link to={tasksUrl}>查看全部 {unfinishedJobs.length} 项任务</Link>}
      </div>}
      {error && <Feedback tone="error">{error}
        <button type="button" className="source-minor" onClick={() => setRefreshVersion(value => value + 1)}>重试</button>
      </Feedback>}

      {token && !empty && <div className="archive-tools">
        <div className="archive-filters" role="group" aria-label="知识来源分类">
          {filters.map(item => <button type="button" key={item.id} aria-pressed={filter === item.id}
            data-filter={item.id} title={item.id === 'drafts' ? '有候选卡待挑选的资料' : undefined}
            onClick={() => updateParams('filter', item.id === 'all' ? '' : item.id)}>
            {item.label}{loaded && <span>{loaded.result.counts[item.id]}</span>}
          </button>)}
          <div className="archive-types" data-active={filters.slice(2).some(item => item.id === filter) || undefined}>
            <MeadowSelect aria-label="来源类型" value={filter}
              displayValue={filters.slice(2).find(item => item.id === filter)?.label ?? '类型'}
              onChange={event => updateParams('filter', event.target.value === 'all' ? '' : event.target.value)}>
              {filters.map(item => <option key={item.id} value={item.id}>
                {item.id === 'all' ? '全部类型' : item.label}{loaded && ` · ${loaded.result.counts[item.id]}`}
              </option>)}
            </MeadowSelect>
          </div>
        </div>
        <div className="archive-controls">
          <div className="archive-sort" data-active={sort !== 'newest' || undefined}><ArchiveIcon name="sort" />
            <MeadowSelect aria-label="来源排序" title={sorts.find(item => item.id === sort)?.label} value={sort}
              onChange={event => updateParams('sort', event.target.value === 'newest' ? '' : event.target.value)}>
              {sorts.map(item => <option key={item.id} value={item.id}>{item.label}</option>)}
            </MeadowSelect>
          </div>
          <button type="button" className="archive-icon" aria-label={grid ? '列表浏览' : '图文浏览'}
            title={grid ? '列表浏览' : '图文浏览'} onClick={() => updateParams('layout', grid ? '' : 'grid')}>
            <ArchiveIcon name={grid ? 'list' : 'grid'} />
          </button>
          <button type="button" className="archive-icon" disabled={loading} aria-label="刷新数据" title="刷新数据" onClick={() => {
            setRefreshVersion(value => value + 1)
            onJobsChanged()
          }}><ArchiveIcon name="refresh" /></button>
        </div>
      </div>}

      {empty ? <div className="archive-welcome">
        <h2>{token ? '收下第一份资料' : '把有用的内容留在这里'}</h2>
        <p>先看完整导读，再挑出值得保存的知识卡。</p>
        {token ? capture : <Link className="btn archive-import" to="/settings">登录后导入<Icon name="arrow" /></Link>}
      </div> : token && <section className="archive-results" aria-label="资料列表" aria-busy={loading} data-grid={grid || undefined}>
        {loading && !archive && <p role="status">正在读取资料…</p>}
        {archive && !archive.total && !error && <div className="archive-nothing">
          <Icon name="search" />
          <h2>{query ? '没有匹配的资料' : filter === 'drafts' ? '暂时没有待选卡' : '此分类暂无资料'}</h2>
          {query && <button className="source-minor" type="button" aria-label="清空搜索并重新输入" onClick={() => {
            updateParams('q', '', true)
            searchField.current?.focus()
          }}>清空搜索</button>}
          {filter !== 'all' && archive.counts.all > 0 && <button className="source-minor" type="button" onClick={() => updateParams('filter', '')}>
            {query ? `查看其他分类的 ${archive.counts.all} 份结果` : '查看全部来源'}<Icon name="arrow" />
          </button>}
        </div>}
        <div className="archive-entries">
          {archive?.sources.map((source) => {
            const params = new URLSearchParams(searchParams)
            params.set('source', source.id)
            return <div className="archive-entry" key={source.id}>
              <SourceEntry source={source} api={api} token={token} updated={sort === 'updated'} query={query}
                url={`/sources?${params.toString()}`}
                remember={() => { setPreviousPosition({ top: window.scrollY, sourceId: source.id, review: false }) }}
                review={() => {
                  setPreviousPosition({ top: window.scrollY, sourceId: source.id, review: true })
                  setParams(params)
                }} />
            </div>
          })}
        </div>
        {pages > 1 && <nav className="archive-pager" aria-label="资料分页">
          <span>{archive?.total} 份</span>
          <button type="button" disabled={page <= 1} onClick={() => updateParams('page', String(page - 1))}>上一页</button>
          {Array.from({ length: Math.min(5, pages) }, (_, index) => Math.max(1, Math.min(page - 2, pages - 4)) + index)
            .map(num => <button type="button" className="archive-page" key={num} aria-current={page === num ? 'page' : undefined}
              onClick={() => updateParams('page', String(num))}>{num}</button>)}
          <button type="button" disabled={page >= pages} onClick={() => updateParams('page', String(page + 1))}>下一页</button>
          <PageJump current={page} total={pages} jump={n => updateParams('page', String(n))}/>
        </nav>}
      </section>}
    </div>
    {importMode && token && <SourceImportDialog api={api} token={token} initialMode={importMode} initialText={input}
      onClose={() => setImportMode(null)} onImported={imported} />}
    {toast && <Toast message={toast} dismiss={dismissToast} />}
  </div>
}
