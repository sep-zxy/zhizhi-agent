import { useCallback, useEffect, useState, type ReactElement, type ReactNode } from 'react'
import { Link, useSearchParams } from 'react-router'
import type { AuthSession, ClientJobItem, ClientSourceItem, IngestSourceResponse, ZhizhiApiClient } from '@zhizhi/client-core'
import type { WikiCardDetail } from '@zhizhi/contracts'
import { SourceImportDialog } from './components/business/SourceImportDialog.tsx'
import { SourceWorkbench } from './components/business/SourceWorkbench.tsx'
import { JobProgress, JobStatus } from './components/business/TaskCenter.tsx'
import { Feedback, GlassPanel, Icon, PillButton, StatusTag, TextButton, Toast } from './components/ui/index.tsx'
import { errorMessage, formatDate } from './format.ts'

const filters = [
  { id: 'all', label: '全部来源' },
  { id: 'links', label: '视频与链接' },
  { id: 'files', label: '本地文档' },
  { id: 'drafts', label: '待确认草稿' },
] as const
type SourceFilter = typeof filters[number]['id']

export function SourcesScenePage({ api, session, jobs, onJobsChanged }: {
  readonly api: ZhizhiApiClient
  readonly session: AuthSession | null
  readonly jobs: readonly ClientJobItem[]
  readonly onJobsChanged: () => void
}): ReactElement {
  const [sources, setSources] = useState<ClientSourceItem[]>([])
  const [selectedId, setSelectedId] = useState<ClientSourceItem['id'] | null>(null)
  const [filter, setFilter] = useState<SourceFilter>('all')
  const [importOpen, setImportOpen] = useState(false)
  const [loading, setLoading] = useState(Boolean(session))
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [toast, setToast] = useState<ReactNode>(null)
  const [refreshVersion, setRefreshVersion] = useState(0)
  const [savedCardIds, setSavedCardIds] = useState<ReadonlyMap<string, WikiCardDetail['id']>>(new Map())
  const [searchParams] = useSearchParams()
  const token = session?.accessToken
  const finishedJobs = jobs.filter(job => job.status === 'succeeded').map(job => job.id).sort().join('|')
  const visibleSources = sources.filter((source) => {
    if (filter === 'links') return source.sourceType === 'video_note' || source.sourceType === 'web_article'
    if (filter === 'files') return source.sourceType === 'local_file'
    if (filter === 'drafts') {
      if (source.disposition !== 'wiki_card') return false
      const drafts = source.frontmatterJson.wikiCardDrafts
      return drafts?.length
        ? drafts.some(draft => !draft.savedCardId && !savedCardIds.has(draft.draftId))
        : !savedCardIds.has(`${source.id}-source`)
    }
    return true
  })
  const selected = visibleSources.find(source => source.id === (selectedId ?? searchParams.get('source'))) ?? visibleSources[0]
  const unfinishedJobs = jobs.filter(job => job.jobType === 'ingest_sub_loop' && job.status !== 'succeeded').filter((job) => {
    if (filter === 'drafts') return job.payload['disposition'] === 'wiki_card'
    if (filter === 'files') return job.payload['pluginId'] === 'document'
    if (filter === 'links') return job.payload['pluginId'] !== 'document'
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
    const preflight = response.preflight
    setNotice(preflight.warningMessage ?? `资料已加入队列，预计整理 ${preflight.estimatedChars.toLocaleString('zh-CN')} 字。`)
    setToast('资料已提交，可在后台任务中查看进度')
    onJobsChanged()
    setRefreshVersion(value => value + 1)
  }

  return <div className="zz-page">
    <div className="zz-hero"><h1>知识来源</h1><p className="zz-muted">读懂一份资料，留下自己的理解。</p></div>
    <div className="zz-row zz-spread">
      <div className="zz-row" role="group" aria-label="来源类型筛选">
        {filters.map(item => <PillButton key={item.id} variant={filter === item.id ? 'accent' : 'ghost'}
          aria-pressed={filter === item.id} onClick={() => setFilter(item.id)}>{item.label}</PillButton>)}
      </div>
      <PillButton onClick={() => setImportOpen(true)} disabled={!session}><Icon name="plus" />导入资料</PillButton>
    </div>
    {!session && <Feedback>请先<Link className="zz-inline-link" to="/settings">登录账号</Link>，再导入和查看个人资料。</Feedback>}
    {error && <Feedback tone="error">{error}</Feedback>}
    {notice && <Feedback title="导入进度">{notice}</Feedback>}
    <div className="zz-panes">
      <GlassPanel className="zz-stack zz-source-list">
        <div className="zz-row zz-spread"><h2>来源列表</h2><span className="zz-muted zz-small">{visibleSources.length} 份资料</span></div>
        {session && <TextButton onClick={() => {
          setLoading(true)
          setRefreshVersion(value => value + 1)
          onJobsChanged()
        }} disabled={loading}>{loading ? '正在读取…' : '刷新列表'}</TextButton>}
        <ul className="zz-list">
          {unfinishedJobs.map((job) => {
            const payloadInput = job.payload['input']
            const titleHint = payloadInput !== null && typeof payloadInput === 'object' && 'titleHint' in payloadInput
              && typeof payloadInput.titleHint === 'string' ? payloadInput.titleHint : '正在整理资料'
            return <li className="zz-unit zz-stack" key={job.id}>
              <div className="zz-row zz-spread"><strong>{titleHint}</strong><JobStatus status={job.status} /></div>
              <JobProgress job={job} />
              {job.errorText && <p className="zz-field-error zz-small">{job.errorText}</p>}
              {job.status === 'failed' && <p className="zz-small zz-muted">可在后台任务中重试。</p>}
            </li>
          })}
          {visibleSources.map(source => <li key={source.id}>
            <button type="button" className="zz-unit zz-list-choice" aria-pressed={selected?.id === source.id}
              onClick={() => setSelectedId(source.id)}>
              <span className="zz-row zz-spread">
                <span className="zz-row"><Icon name={source.sourceType === 'local_file' ? 'file' : 'video'} />
                  {source.pluginId === 'bilibili' ? 'B 站' : source.pluginId === 'douyin' ? '抖音' : source.sourceType === 'local_file' ? '本地文档' : source.pluginId}
                </span><StatusTag status="review">已就绪</StatusTag>
              </span>
              <strong>{source.title}</strong><span className="zz-small zz-muted">{formatDate(source.createdAt)}</span>
            </button>
          </li>)}
        </ul>
        {!loading && session && visibleSources.length === 0 && unfinishedJobs.length === 0 && <p className="zz-muted zz-small">
          {filter === 'all' ? '还没有导入资料，点击「导入资料」开始。' : '当前筛选下暂无来源。'}
        </p>}
      </GlassPanel>
      {selected && token ? <SourceWorkbench key={selected.id} source={selected} api={api} token={token}
        onUpdated={updated => setSources(items => items.map(item => item.id === updated.id ? updated : item))}
        savedCardIds={savedCardIds} onDraftSaved={(key, cardId) => {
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
        : <GlassPanel className="zz-stack"><h2>资料工作台</h2>
          <p className="zz-muted">选择一份已整理的来源，预览正文、编辑配图或保存候选知识卡。</p>
        </GlassPanel>}
    </div>
    {importOpen && token && <SourceImportDialog api={api} token={token} onClose={() => setImportOpen(false)} onImported={imported} />}
    {toast && <Toast message={toast} dismiss={dismissToast} />}
  </div>
}
