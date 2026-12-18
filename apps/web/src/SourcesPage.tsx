import { useCallback, useEffect, useRef, useState, type ReactElement, type ReactNode } from 'react'
import { Link, useSearchParams } from 'react-router'
import { GitCollectorPanel } from './GitCollectorPanel.tsx'
import { GitWikiCardDraft, type GitWikiSaveState } from './GitWikiCardDraft.tsx'
import { MarkdownPreview } from './MarkdownPreview.tsx'
import { SourceCardStack } from './SourceCardStack.tsx'
import { useSourceAccount } from './SourceAccount.tsx'
import {
  ZhizhiApiError,
  type ClientJobItem,
  type ClientSourceItem,
} from '@zhizhi/client-core'

type SourceId = ClientSourceItem['id']

const SAMPLE_DOUYIN_INPUT =
  '5.89 复制打开抖音，看看【RabbittuX的作品】数万人催更的Purrge win版本来啦 # AI... https://v.douyin.com/enP6_nqH4bQ/ m@Q.kP 06/16 :0pm mDU:/'

function formatTimestamp(sec: number | undefined): string {
  if (sec === undefined || !Number.isFinite(sec)) return ''
  const total = Math.max(0, Math.floor(sec))
  const mm = String(Math.floor(total / 60)).padStart(2, '0')
  const ss = String(total % 60).padStart(2, '0')
  return `${mm}:${ss}`
}

function gitCommitRange(source: ClientSourceItem): string {
  const prefix = 'commit:'
  const range = source.frontmatterJson.originRef.anchors.find(anchor => anchor.startsWith(prefix))?.slice(prefix.length)
  return range || '未记录'
}

function SourceEmptyState({ children }: { children: ReactNode }) {
  return <div className="empty grow source-empty">
    <span className="empty-symbol" aria-hidden="true">◌</span>
    {children}
  </div>
}

export function SourcesScenePage(): ReactElement {
  const { api, session, updateSession, shareInput, setShareInput } = useSourceAccount()
  const [params, setParams] = useSearchParams()
  const showJobs = params.get('view') === 'jobs'
  const loginUrl = showJobs ? '/settings?from=jobs' : '/settings?from=sources'
  const [expired, setExpired] = useState(false)
  const currentSession = useRef(session)
  useEffect(() => {
    currentSession.current = session
    return () => {
      if (currentSession.current === session) currentSession.current = null
    }
  }, [session])

  const handleSessionExpired = useCallback((token: string): void => {
    if (currentSession.current?.accessToken !== token) return
    updateSession(null)
    setExpired(true)
  }, [updateSession])

  const [jobs, setJobs] = useState<ClientJobItem[]>([])
  const [sources, setSources] = useState<ClientSourceItem[]>([])
  const [cardRefresh, setCardRefresh] = useState(0)
  const [selectedSourceId, setSelectedSourceId] = useState<SourceId | null>(null)
  const [previewMode, setPreviewMode] = useState<'rendered' | 'raw' | 'json'>('rendered')
  const [wikiSaveStates, setWikiSaveStates] = useState<ReadonlyMap<SourceId, GitWikiSaveState>>(() => new Map())
  const wikiSaveLocks = useRef(new Set<SourceId>())

  const [submitting, setSubmitting] = useState(false)
  const [statusNotice, setStatusNotice] = useState<string | null>(null)
  const [errorNotice, setErrorNotice] = useState<string | null>(null)
  const [trackingJobId, setTrackingJobId] = useState<string | null>(null)

  const refreshAll = useCallback(async (token: string): Promise<void> => {
    const requestSession = currentSession.current
    if (requestSession?.accessToken !== token) return
    try {
      const [jobList, sourceList] = await Promise.all([
        api.listJobs(token),
        api.listSources(token),
      ])
      if (currentSession.current !== requestSession) return
      const reversedJobs = [...jobList].reverse()
      setJobs(reversedJobs)
      setSources(sourceList)

      // 如果正在跟踪的任务已完成且产出了 sourceId，自动切过去方便第一时间看输出
      if (trackingJobId) {
        const tracked = reversedJobs.find(j => j.id === trackingJobId)
        if (tracked?.status === 'succeeded' && tracked.result?.sourceId) {
          setSelectedSourceId(tracked.result.sourceId)
          setTrackingJobId(null)
        } else if (tracked?.status === 'failed') {
          setTrackingJobId(null)
        }
      } else {
        setSelectedSourceId((prev) => {
          if (prev && sourceList.some(s => s.id === prev)) return prev
          return sourceList[0]?.id ?? null
        })
      }
    } catch (err) {
      if (currentSession.current !== requestSession) return
      if (err instanceof ZhizhiApiError && err.status === 401) {
        handleSessionExpired(token)
        return
      }
      setErrorNotice(err instanceof Error ? err.message : String(err))
    }
  }, [api, handleSessionExpired, trackingJobId])

  useEffect(() => {
    if (!session) return
    void refreshAll(session.accessToken)
  }, [refreshAll, session])

  const hasActiveJobs = jobs.some(j => j.status === 'queued' || j.status === 'running')
  useEffect(() => {
    if (!session || (!hasActiveJobs && !trackingJobId)) return
    const timer = window.setInterval(() => {
      void refreshAll(session.accessToken)
    }, 1_200)
    return () => window.clearInterval(timer)
  }, [hasActiveJobs, refreshAll, session, trackingJobId])

  async function handleIngestSubmit(): Promise<void> {
    if (!session || currentSession.current !== session) return
    const text = shareInput.trim()
    if (!text) {
      setErrorNotice('请先粘贴抖音分享口令或视频/图文链接。')
      return
    }

    setSubmitting(true)
    setErrorNotice(null)
    setStatusNotice(null)

    const isPureUrl = /^https?:\/\/\S+$/i.test(text)
    try {
      const res = await api.ingestSource(session.accessToken, {
        sourceType: 'video_note',
        ...(isPureUrl ? { url: text } : { rawText: text }),
        disposition: 'wiki_card',
        maxKeyframes: 4,
        runNow: false,
      })

      if (currentSession.current !== session) return
      setTrackingJobId(res.jobId)
      if (res.job?.result?.sourceId) {
        setSelectedSourceId(res.job.result.sourceId)
      }
      const warnText = res.preflight.warningMessage ? `（提示：${res.preflight.warningMessage}）` : ''
      setStatusNotice(`已投递至插件 ${res.pluginId} · 任务 ${res.jobId}${warnText}`)
      setShareInput('')
      await refreshAll(session.accessToken)
    } catch (err) {
      if (currentSession.current === session) setErrorNotice(err instanceof Error ? err.message : String(err))
    } finally {
      if (currentSession.current === session) setSubmitting(false)
    }
  }

  async function saveDraftWikiCard(source: ClientSourceItem, title: string, bodyMarkdown: string): Promise<void> {
    if (!session || currentSession.current !== session || wikiSaveLocks.current.has(source.id)) return
    // Keep the lock across source selection changes and after success, not just until the form rerenders.
    wikiSaveLocks.current.add(source.id)
    setWikiSaveStates(previous => new Map(previous).set(source.id, { status: 'saving' }))
    try {
      const card = await api.createWikiCard(session.accessToken, {
        title,
        bodyMarkdown,
        sourceRefs: [{ sourceId: source.id, title: source.title }],
      })
      if (currentSession.current !== session) return
      setWikiSaveStates(previous => new Map(previous).set(source.id, { status: 'saved', cardId: card.id, title: card.title }))
      setCardRefresh(value => value + 1)
    } catch (err) {
      if (currentSession.current !== session) return
      wikiSaveLocks.current.delete(source.id)
      if (err instanceof ZhizhiApiError && err.status === 401) {
        handleSessionExpired(session.accessToken)
        return
      }
      const message = err instanceof ZhizhiApiError && err.code === 'VALIDATION_FAILED'
        ? '请检查标题与 Markdown 内容后再保存。'
        : '未能确认保存结果。重试前请先核对知识卡是否已创建。'
      setWikiSaveStates(previous => new Map(previous).set(source.id, { status: 'error', message }))
    }
  }

  const selectedSource = sources.find(s => s.id === selectedSourceId) ?? sources[0] ?? null
  const isGitSource = selectedSource?.sourceType === 'git_summary'
  const canSaveDraft = selectedSource?.disposition === 'wiki_card'
    && (isGitSource || selectedSource.sourceType === 'local_file')
  const draftSaveState = selectedSource && canSaveDraft ? wikiSaveStates.get(selectedSource.id) : undefined
  const draftLabel = canSaveDraft
    ? (draftSaveState?.status === 'saved' ? '已保存知识卡' : '知识卡草稿')
    : '知识卡草稿（未写正式库）'
  const selectedSourceJob = selectedSource
    ? jobs.find(j => j.result?.sourceId === selectedSource.id) ?? null
    : null

  return (
    <div className={showJobs ? 'stack' : 'source-page stack grow'}>
      <div className="row-between source-toolbar">
        <nav className="tabs" aria-label="知识来源分类">
          <Link to="/sources" className="tab" aria-current={!showJobs ? 'page' : undefined}>全部来源</Link>
          <Link to="/sources?view=jobs" className="tab" aria-current={showJobs ? 'page' : undefined}>后台任务</Link>
        </nav>
        {session && <div className="wrap small"><span>{session.user.displayName}</span>
          <button className="btn compact" onClick={() => {
            setCardRefresh(value => value + 1)
            void refreshAll(session.accessToken)
          }}>刷新数据</button>
        </div>}
      </div>

      {showJobs ? <section className="glass stack">
        <div className="row-between"><h2>后台任务</h2><span className="caption muted">{session && hasActiveJobs ? '正在处理' : '来源解析'}</span></div>
        {session ? <>
          {jobs.length === 0 ? (
            <div className="rounded-lg border border-dashed border-line p-3 text-xs text-muted">
              暂无任务，提交链接后这里实时显示解析 → ASR → 截帧 → LLM 子循环进度。
            </div>
          ) : (
            <div className="max-h-52 space-y-2 overflow-y-auto pr-1">
              {jobs.map(job => (
                <button
                  key={job.id}
                  type="button"
                  onClick={() => {
                    if (job.result?.sourceId) {
                      setSelectedSourceId(job.result.sourceId)
                      setParams({})
                    }
                  }}
                  className="block w-full rounded-lg border border-line bg-surface p-2 text-left hover:border-brand"
                >
                  <div className="flex items-center justify-between gap-2 text-[11px]">
                    <span className="font-mono font-medium text-ink">{job.id}</span>
                    <span
                      className={`rounded-full px-2 py-0.5 font-medium ${
                        job.status === 'succeeded'
                          ? 'bg-leaf text-ink'
                          : job.status === 'failed'
                            ? 'bg-blush text-alert'
                            : 'bg-amber text-warn'
                      }`}
                    >
                      {job.status} · {job.progress}%
                    </span>
                  </div>
                  <div className="mt-1.5 h-1.5 overflow-hidden rounded-full bg-surface">
                    <div
                      className="h-full bg-brand transition-all"
                      style={{ width: `${Math.max(0, Math.min(100, job.progress))}%` }}
                    />
                  </div>
                  {job.errorText ? (
                    <div className="mt-1 text-[11px] text-alert">{job.errorText}</div>
                  ) : null}
                  {job.result?.warnings && job.result.warnings.length > 0 ? (
                    <div className="mt-1 text-[11px] text-warn">
                      降级：{job.result.warnings.join('；')}
                    </div>
                  ) : null}
                </button>
              ))}
            </div>
          )}
        </> : <p className="empty"><Link className="text-btn" to={loginUrl}>
          {expired ? '登录已过期，重新登录' : '查看我的任务'}
        </Link></p>}
      </section> : <>
        <div className="workspace-grid">
          <section className="glass stack source-list-panel">
            <div className="row-between"><h2>知识来源</h2>{session && <span className="caption muted">{sources.length} 份资料</span>}</div>
            <div className="stack grow source-directory">
              {session && sources.length ? sources.map((src) => {
                const isSelected = src.id === selectedSource?.id
                const isGit = src.sourceType === 'git_summary'
                const commitRange = isGit ? gitCommitRange(src) : null
                return (
                  <button key={src.id} className={`list-button ${isSelected ? 'selected' : ''}`}
                    aria-pressed={isSelected} onClick={() => setSelectedSourceId(src.id)}>
                    <span className="tag">{isGit ? 'Git' : src.pluginId}</span><h3>{src.title}</h3>
                    {isGit ? (
                      <span className="caption muted">仓库：{src.frontmatterJson.originRef.label}</span>
                    ) : (
                      <span className="caption muted">{src.frontmatterJson.assets.length} 张图 · {src.disposition}</span>
                    )}
                    {commitRange ? (
                      <span className="caption muted">Commit 范围：<code>{commitRange}</code></span>
                    ) : null}
                  </button>
                )
              }) : <SourceEmptyState>{session ? <p>暂无资料，可以从下方导入第一份。</p> :
                <Link className="text-btn" to={loginUrl}>{expired ? '登录已过期，重新登录' : '登录查看我的来源'}</Link>}</SourceEmptyState>}
            </div>
          </section>
          {session && selectedSource ? (
            <SourceCardStack key={selectedSource.id} source={selectedSource} jobs={jobs} api={api}
              accessToken={session.accessToken} refresh={cardRefresh}>
              <div className="flex flex-wrap items-start justify-between gap-3 border-b border-dashed border-line pb-3">
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="rounded-full bg-leaf px-2 py-0.5 font-mono text-[11px] font-medium text-ink">
                      {isGitSource ? 'Git 摘要' : selectedSource.pluginId}
                    </span>
                    <span className="rounded-full bg-amber px-2 py-0.5 text-[11px] font-medium text-warn">
                      {selectedSource.disposition === 'wiki_card' ? draftLabel : selectedSource.disposition}
                    </span>
                    {selectedSource.frontmatterJson.parseTrace?.subLoopModel ? (
                      <span className="rounded-full bg-mist px-2 py-0.5 font-mono text-[11px] text-info">
                        LLM: {selectedSource.frontmatterJson.parseTrace.subLoopModel} ·{' '}
                        {selectedSource.frontmatterJson.parseTrace.tokensUsed} tokens
                      </span>
                    ) : null}
                    <span className="rounded-full bg-surface px-2 py-0.5 font-mono text-[11px] text-muted">
                      {selectedSource.frontmatterJson.assets.length} 张已落盘图片
                    </span>
                  </div>
                  <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted">
                    <span className="min-w-0 break-words">
                      {isGitSource ? '仓库：' : ''}{selectedSource.frontmatterJson.originRef.label}
                    </span>
                    {!isGitSource && selectedSource.frontmatterJson.originRef.url ? (
                      <a
                        href={selectedSource.frontmatterJson.originRef.url}
                        target="_blank"
                        rel="noreferrer"
                        className="font-semibold text-brand underline underline-offset-2"
                      >
                        查看原视频
                      </a>
                    ) : null}
                    <span className="font-mono text-[11px]">sourceId={selectedSource.id}</span>
                  </div>
                  {isGitSource ? (
                    <p className="mt-1 break-all text-xs text-muted">
                      Commit 范围：<code>{gitCommitRange(selectedSource)}</code>
                    </p>
                  ) : null}
                </div>

                {/* 视图切换：Markdown 渲染 / 原始 MD / 元数据 JSON */}
                <div className="flex flex-wrap rounded-full border border-line bg-surface p-1 text-xs font-medium">
                  {(
                    [
                      { id: 'rendered', label: 'MD 渲染视图' },
                      { id: 'raw', label: 'Markdown 源码' },
                      { id: 'json', label: '元信息 JSON' },
                    ] as const
                  ).map(tab => (
                    <button
                      key={tab.id}
                      type="button"
                      onClick={() => setPreviewMode(tab.id)}
                      className={`rounded-full px-2.5 py-1 transition ${
                        previewMode === tab.id
                          ? 'bg-brand text-white'
                          : 'text-muted hover:text-ink'
                      }`}
                    >
                      {tab.label}
                    </button>
                  ))}
                </div>
              </div>

              {selectedSource && canSaveDraft ? (
                <GitWikiCardDraft
                  key={selectedSource.id}
                  source={selectedSource}
                  saveState={draftSaveState}
                  onSave={(title, bodyMarkdown) => saveDraftWikiCard(selectedSource, title, bodyMarkdown)}
                  renderPreview={markdown => (
                    <MarkdownPreview markdown={markdown} accessToken={session.accessToken} api={api} allowRemoteImages={false} />
                  )}
                />
              ) : null}

              {/* 若本次任务存在降级告警，顶部直接提示 */}
              {selectedSourceJob?.result?.warnings && selectedSourceJob.result.warnings.length > 0 ? (
                <div className="mt-3 rounded-lg border border-warn bg-amber px-3 py-2 text-xs text-warn">
                  降级提示：{selectedSourceJob.result.warnings.join('；')}
                </div>
              ) : null}

              {/* 已落盘关键帧/图片画廊（直接可见，不依赖正文是否引用） */}
              {selectedSource.frontmatterJson.assets.length > 0 ? (
                <div className="mt-3 rounded-lg border border-line bg-surface p-3">
                  <div className="mb-2 flex items-center justify-between text-xs font-medium text-ink">
                    <span>已落盘截图 / 图片资产（LocalFs 租户隔离目录直出）</span>
                    <span className="font-mono text-[11px] font-normal text-muted">
                      点击可新标签打开原图
                    </span>
                  </div>
                  <div className="grid grid-cols-2 gap-2.5 md:grid-cols-4">
                    {selectedSource.frontmatterJson.assets.map((asset) => {
                      const imgUrl = api.resolveAssetUrl(session.accessToken, asset.url)
                      return (
                        <a
                          key={asset.id}
                          href={imgUrl}
                          target="_blank"
                          rel="noreferrer"
                          className="group overflow-hidden rounded-lg border border-line bg-white transition hover:border-brand"
                        >
                          <div className="aspect-video w-full overflow-hidden bg-dark">
                            <img
                              src={imgUrl}
                              alt={asset.caption ?? asset.id}
                              loading="lazy"
                              className="h-full w-full object-cover transition group-hover:scale-105"
                            />
                          </div>
                          <div className="p-1.5">
                            <div className="line-clamp-2 text-[11px] font-semibold text-ink">
                              {asset.caption ?? asset.id}
                            </div>
                            {asset.timestampSec !== undefined ? (
                              <div className="mt-0.5 font-mono text-[10px] text-muted">
                                @{formatTimestamp(asset.timestampSec)} ({asset.timestampSec.toFixed(1)}s)
                              </div>
                            ) : null}
                          </div>
                        </a>
                      )
                    })}
                  </div>
                </div>
              ) : null}

              {/* 正文输出区 */}
              <div className="mt-4 flex-1 overflow-y-auto pr-1">
                {previewMode === 'rendered' ? (
                  <MarkdownPreview
                    markdown={selectedSource.standardMarkdown}
                    accessToken={session.accessToken}
                    api={api}
                    allowRemoteImages={!isGitSource}
                  />
                ) : null}

                {previewMode === 'raw' ? (
                  <pre className="overflow-x-auto rounded-lg bg-dark p-4 font-mono text-xs leading-relaxed text-anti">
                    {selectedSource.standardMarkdown}
                  </pre>
                ) : null}

                {previewMode === 'json' ? (
                  <pre className="overflow-x-auto rounded-lg bg-dark p-4 font-mono text-xs leading-relaxed text-anti">
                    {JSON.stringify(
                      {
                        sourceId: selectedSource.id,
                        userId: selectedSource.userId,
                        pluginId: selectedSource.pluginId,
                        disposition: selectedSource.disposition,
                        contentHash: selectedSource.contentHash,
                        createdAt: selectedSource.createdAt,
                        updatedAt: selectedSource.updatedAt,
                        frontmatter: selectedSource.frontmatterJson,
                      },
                      null,
                      2,
                    )}
                  </pre>
                ) : null}
              </div>
            </SourceCardStack>
          ) : <section className="card-stack" aria-label="资料详情">
            <div className="glass stack grow"><SourceEmptyState><p>选择一份资料查看内容</p></SourceEmptyState></div>
          </section>}
        </div>

        <section className="glass import-zone" aria-label="导入资料">
          <span className="import-icon" aria-hidden="true">
            <svg width="20" height="20" viewBox="0 0 24 24"><path d="M12 15V4m0 0L8 8m4-4 4 4M5 15v3a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-3"/></svg>
          </span>
          <div className="composer">
            <textarea rows={1} aria-label="抖音分享口令或链接" placeholder="粘贴抖音分享口令或视频链接…"
              value={shareInput} onChange={e => setShareInput(e.target.value)} />
            <button className="btn compact" onClick={() => setShareInput(SAMPLE_DOUYIN_INPUT)}>填入示例</button>
            {session ? <button className="btn dark compact" disabled={submitting} onClick={() => void handleIngestSubmit()}>
              {submitting ? '提交中…' : '导入资料'}
            </button> : <Link className="btn dark compact" to={loginUrl}>导入资料</Link>}
          </div>
        </section>

        {session ? (
          <GitCollectorPanel
            key={session.user.userId}
            api={api}
            accessToken={session.accessToken}
            onSessionExpired={handleSessionExpired}
          />
        ) : null}
      </>}
      {session && statusNotice && <p className="notice" role="status">{statusNotice}{!showJobs &&
        <Link className="text-btn ml-2" to="/sources?view=jobs">查看进度 →</Link>}</p>}
      {session && errorNotice && <p className="notice error-text" role="alert">{errorNotice}</p>}
    </div>
  )
}
