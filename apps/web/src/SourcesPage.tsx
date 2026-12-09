import { useCallback, useEffect, useMemo, useState, type ReactElement } from 'react'
import { Link, useSearchParams } from 'react-router'
import Markdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import {
  ZhizhiApiClient,
  ZhizhiApiError,
  type AuthSession,
  type ClientJobItem,
  type ClientSourceItem,
  type PluginHealthItem,
} from '@zhizhi/client-core'
import type { SourceDisposition } from '@zhizhi/contracts'

const SESSION_STORAGE_KEY = 'zhizhi_web_auth_session_v1'
const SAMPLE_DOUYIN_INPUT =
  '5.89 复制打开抖音，看看【RabbittuX的作品】数万人催更的Purrge win版本来啦 # AI... https://v.douyin.com/enP6_nqH4bQ/ m@Q.kP 06/16 :0pm mDU:/'

type WorkbenchTab = 'douyin_ingest' | 'more_sources' | 'wiki_cards' | 'quiz_drill' | 'mistakes_review'

const WORKBENCH_SLOTS: ReadonlyArray<{
  readonly id: WorkbenchTab
  readonly label: string
  readonly badge: string
  readonly ready: boolean
  readonly description: string
  readonly plannedContract: string
}> = [
  {
    id: 'douyin_ingest',
    label: '来源采集测试台',
    badge: '已就绪 · 抖音',
    ready: true,
    description: '实时测试来源插槽 → ASR/字幕 → L1/L2 截帧 → LLM 子循环 → StandardMarkdown 持久化落库与图文渲染',
    plannedContract: 'POST /api/v1/sources/ingest · GET /api/v1/sources · GET /api/v1/assets',
  },
  {
    id: 'more_sources',
    label: '扩展来源插槽',
    badge: '预留槽位',
    ready: false,
    description: 'B 站视频/图文、小红书笔记、YouTube、PDF/HTML/Markdown 文档与外部 MCP 来源，共享公共 ASR 与截帧能力域',
    plannedContract: 'packages/ingest/plugin-* · SourcePluginRegistry (ADR-02)',
  },
  {
    id: 'wiki_cards',
    label: '知识卡草稿与正式入库',
    badge: '预留槽位',
    ready: false,
    description: '草稿编辑、显式「保存入库」确认、自动触发默认 2 道选择题（认知理解 + 情境应用预测）及改卡判重补题',
    plannedContract: 'ADR-03 写库保护 · wiki_cards · async_jobs',
  },
  {
    id: 'quiz_drill',
    label: '题库练习与出题工具',
    badge: '预留槽位',
    ready: false,
    description: '选择题（V1）、判断/填空/问答（V1.5）题型插件槽位，与 Pi Agent 动态 Tool 白名单联动',
    plannedContract: 'quizzes · QuizPluginRegistry',
  },
  {
    id: 'mistakes_review',
    label: '独立错题本与复盘',
    badge: '预留槽位',
    ready: false,
    description: '与入库事务解耦的独立错题流，支持错因标注、周期复习、归档与删除',
    plannedContract: 'mistakes · 独立状态流转',
  },
]

const DISPOSITION_OPTIONS: ReadonlyArray<{
  readonly value: SourceDisposition
  readonly label: string
  readonly hint: string
}> = [
  { value: 'wiki_card', label: '生成知识卡草稿', hint: '落盘 raw_sources 并返回草稿预览，用户保存前不写正式库' },
  { value: 'archive_only', label: '仅归档来源', hint: '沉淀至 raw_sources 供后续检索与引用' },
  { value: 'todo_queue', label: '加入待学清单', hint: '归档并写入待学队列' },
]

function loadStoredSession(): AuthSession | null {
  try {
    const raw = window.localStorage.getItem(SESSION_STORAGE_KEY)
    if (!raw) return null
    const parsed: unknown = JSON.parse(raw)
    if (
      parsed !== null
      && typeof parsed === 'object'
      && 'accessToken' in parsed
      && 'user' in parsed
    ) {
      return parsed as AuthSession
    }
    return null
  } catch (_err) {
    // Corrupted localStorage entry is safely ignored.
    return null
  }
}

function saveStoredSession(session: AuthSession | null): void {
  try {
    if (!session) {
      window.localStorage.removeItem(SESSION_STORAGE_KEY)
    } else {
      window.localStorage.setItem(SESSION_STORAGE_KEY, JSON.stringify(session))
    }
  } catch (_err) {
    // Ignore storage quota or private-mode restrictions.
  }
}

function formatTimestamp(sec: number | undefined): string {
  if (sec === undefined || !Number.isFinite(sec)) return ''
  const total = Math.max(0, Math.floor(sec))
  const mm = String(Math.floor(total / 60)).padStart(2, '0')
  const ss = String(total % 60).padStart(2, '0')
  return `${mm}:${ss}`
}

function MarkdownPreview({
  markdown,
  accessToken,
  api,
}: {
  readonly markdown: string
  readonly accessToken: string
  readonly api: ZhizhiApiClient
}): ReactElement {
  return (
    <div className="space-y-3 text-sm leading-7 text-ink">
      <Markdown
        remarkPlugins={[remarkGfm]}
        urlTransform={(url) => {
          if (url.startsWith('asset://')) {
            return api.resolveAssetUrl(accessToken, url)
          }
          if (/^(https?:\/\/|mailto:|\/)/i.test(url)) {
            return url
          }
          return ''
        }}
        components={{
          h1: ({ children }) => (
            <h1 className="border-b border-line pb-2 text-lg font-semibold text-ink">{children}</h1>
          ),
          h2: ({ children }) => (
            <h2 className="mt-4 text-base font-semibold text-ink">{children}</h2>
          ),
          h3: ({ children }) => (
            <h3 className="mt-3 text-sm font-medium text-brand">{children}</h3>
          ),
          h4: ({ children }) => (
            <h4 className="mt-2.5 text-sm font-medium text-ink">{children}</h4>
          ),
          p: ({ children }) => <p className="my-2">{children}</p>,
          ul: ({ children }) => <ul className="my-2 list-disc space-y-1 pl-5">{children}</ul>,
          ol: ({ children }) => <ol className="my-2 list-decimal space-y-1 pl-5">{children}</ol>,
          li: ({ children }) => <li className="leading-relaxed">{children}</li>,
          blockquote: ({ children }) => (
            <blockquote className="my-2 border-l-4 border-brand bg-leaf px-3 py-1.5 text-ink">
              {children}
            </blockquote>
          ),
          code: ({ children, className }) => {
            const isBlock = Boolean(className)
            if (isBlock) {
              return (
                <code className="block overflow-x-auto rounded-lg bg-dark p-3 font-mono text-xs text-anti">
                  {children}
                </code>
              )
            }
            return (
              <code className="rounded bg-leaf px-1.5 py-0.5 font-mono text-xs text-ink">
                {children}
              </code>
            )
          },
          a: ({ href, children }) => (
            <a
              href={href}
              target="_blank"
              rel="noreferrer"
              className="font-semibold text-brand underline underline-offset-2 hover:text-ink"
            >
              {children}
            </a>
          ),
          table: ({ children }) => (
            <div className="my-3 overflow-x-auto">
              <table className="w-full border-collapse text-xs">{children}</table>
            </div>
          ),
          th: ({ children }) => (
            <th className="border border-line bg-leaf px-2.5 py-1.5 text-left font-medium text-ink">
              {children}
            </th>
          ),
          td: ({ children }) => <td className="border border-line px-2.5 py-1.5">{children}</td>,
          img: ({ src, alt }) => {
            if (!src) return null
            return (
              <span className="my-3 block overflow-hidden rounded-lg border border-line bg-surface">
                <img
                  src={src}
                  alt={alt ?? '关键帧截图'}
                  loading="lazy"
                  className="max-h-96 w-full bg-dark object-contain"
                />
                {alt ? (
                  <span className="block border-t border-line px-3 py-1.5 text-xs text-muted">
                    {alt}
                  </span>
                ) : null}
              </span>
            )
          },
        }}
      >
        {markdown}
      </Markdown>
    </div>
  )
}

export function SourcesScenePage(): ReactElement {
  const api = useMemo(() => new ZhizhiApiClient(), [])

  const [params, setParams] = useSearchParams()
  const showJobs = params.get('view') === 'jobs'
  const [session, setSession] = useState<AuthSession | null>(() => loadStoredSession())
  const [email, setEmail] = useState('dev@zhizhi.local')
  const [displayName, setDisplayName] = useState('本地测试账号')
  const [password, setPassword] = useState('zhizhi123456')
  const [authBusy, setAuthBusy] = useState(false)
  const [authError, setAuthError] = useState<string | null>(null)

  const [plugins, setPlugins] = useState<PluginHealthItem[]>([])
  const [jobs, setJobs] = useState<ClientJobItem[]>([])
  const [sources, setSources] = useState<ClientSourceItem[]>([])
  const [selectedSourceId, setSelectedSourceId] = useState<string | null>(null)
  const [previewMode, setPreviewMode] = useState<'rendered' | 'raw' | 'json'>('rendered')

  const [shareInput, setShareInput] = useState('')
  const [titleHint, setTitleHint] = useState('')
  const [disposition, setDisposition] = useState<SourceDisposition>('wiki_card')
  const [maxKeyframes, setMaxKeyframes] = useState(4)
  const [submitting, setSubmitting] = useState(false)
  const [statusNotice, setStatusNotice] = useState<string | null>(null)
  const [errorNotice, setErrorNotice] = useState<string | null>(null)
  const [trackingJobId, setTrackingJobId] = useState<string | null>(null)

  const refreshAll = useCallback(async (token: string): Promise<void> => {
    try {
      const [pluginList, jobList, sourceList] = await Promise.all([
        api.listPlugins(token),
        api.listJobs(token),
        api.listSources(token),
      ])
      const reversedJobs = [...jobList].reverse()
      setPlugins(pluginList)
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
      if (err instanceof ZhizhiApiError && err.status === 401) {
        saveStoredSession(null)
        setSession(null)
        setAuthError('登录态已过期，请重新登录。')
        return
      }
      setErrorNotice(err instanceof Error ? err.message : String(err))
    }
  }, [api, trackingJobId])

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

  async function handleQuickDevAuth(): Promise<void> {
    setAuthBusy(true)
    setAuthError(null)
    try {
      let next: AuthSession
      try {
        next = await api.login({ email: email.trim(), password })
      } catch (err) {
        if (err instanceof ZhizhiApiError && err.status === 401) {
          next = await api.register({
            email: email.trim(),
            displayName: displayName.trim() || '本地测试账号',
            password,
          })
        } else {
          throw err
        }
      }
      saveStoredSession(next)
      setSession(next)
    } catch (err) {
      setAuthError(err instanceof Error ? err.message : String(err))
    } finally {
      setAuthBusy(false)
    }
  }

  function handleLogout(): void {
    saveStoredSession(null)
    setSession(null)
    setPlugins([])
    setJobs([])
    setSources([])
    setSelectedSourceId(null)
    setTrackingJobId(null)
    setStatusNotice(null)
    setErrorNotice(null)
  }

  async function handleIngestSubmit(runNow: boolean): Promise<void> {
    if (!session) return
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
        ...(titleHint.trim() ? { titleHint: titleHint.trim() } : {}),
        disposition,
        maxKeyframes,
        runNow,
      })

      setTrackingJobId(res.jobId)
      if (res.job?.result?.sourceId) {
        setSelectedSourceId(res.job.result.sourceId)
      }
      const warnText = res.preflight.warningMessage ? `（提示：${res.preflight.warningMessage}）` : ''
      setStatusNotice(`已投递至插件 ${res.pluginId} · 任务 ${res.jobId}${warnText}`)
      setShareInput('')
      setTitleHint('')
      await refreshAll(session.accessToken)
    } catch (err) {
      setErrorNotice(err instanceof Error ? err.message : String(err))
    } finally {
      setSubmitting(false)
    }
  }

  const selectedSource = sources.find(s => s.id === selectedSourceId) ?? sources[0] ?? null
  const selectedSourceJob = selectedSource
    ? jobs.find(j => j.result?.sourceId === selectedSource.id) ?? null
    : null

  return (
    <div className="source-page stack">
      <div className="row-between source-toolbar">
        <nav className="tabs" aria-label="知识来源分类">
          <Link to="/sources" className="tab" aria-current={!showJobs ? 'page' : undefined}>全部来源</Link>
          <Link to="/sources?view=jobs" className="tab" aria-current={showJobs ? 'page' : undefined}>后台任务</Link>
        </nav>
        {session && <div className="wrap small"><span>{session.user.displayName}</span>
          <button className="btn compact" onClick={() => void refreshAll(session.accessToken)}>刷新数据</button>
          <button className="btn compact" onClick={handleLogout}>切换账号</button>
        </div>}
      </div>

      {!session && <form className="glass stack" onSubmit={(event) => {
        event.preventDefault()
        void handleQuickDevAuth()
      }}>
        <div><h2>登录知枝</h2><p className="small muted">登录后可导入资料，查看自己的来源和解析任务。</p></div>
        <div className="login-fields">
          <label>邮箱<input type="email" className="input" autoComplete="username" required value={email} onChange={e => setEmail(e.target.value)}/></label>
          <label>昵称<input className="input" autoComplete="nickname" value={displayName} onChange={e => setDisplayName(e.target.value)}/></label>
          <label>密码<input className="input" type="password" autoComplete="current-password" required minLength={8}
            value={password} onChange={e => setPassword(e.target.value)}/></label>
          <button className="btn dark" disabled={authBusy}>{authBusy ? '认证中…' : '一键登录 / 注册'}</button>
        </div>
        {authError && <p className="error-text" role="alert">{authError}</p>}
      </form>}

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
        </> : <p className="empty">登录后查看任务进度。</p>}
      </section> : <>
        <div className="workspace-grid">
          <section className="glass stack">
            <div className="row-between"><h2>知识来源</h2><span className="caption muted">{session ? `${sources.length} 份资料` : '尚未登录'}</span></div>
            {session && sources.length ? <div className="stack directory">{sources.map(src => (
              <button key={src.id} className={`list-button ${src.id === selectedSource?.id ? 'selected' : ''}`}
                aria-pressed={src.id === selectedSource?.id} onClick={() => setSelectedSourceId(src.id)}>
                <span className="tag">{src.pluginId}</span><h3>{src.title}</h3>
                <span className="caption muted">{src.frontmatterJson.assets.length} 张图 · {src.disposition}</span>
              </button>
            ))}</div> : <p className="empty small">{session ? '暂无来源，导入第一份资料后会显示在这里。' : '登录后可查看已导入的资料。'}</p>}
          </section>
          <section className="glass source-paper stack">
            {session && selectedSource ? (
              <>
                <div className="flex flex-wrap items-start justify-between gap-3 border-b border-dashed border-line pb-3">
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="rounded-full bg-leaf px-2 py-0.5 font-mono text-[11px] font-medium text-ink">
                        {selectedSource.pluginId}
                      </span>
                      <span className="rounded-full bg-amber px-2 py-0.5 text-[11px] font-medium text-warn">
                        {selectedSource.disposition === 'wiki_card' ? '知识卡草稿（未写正式库）' : selectedSource.disposition}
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
                    <h2 className="mt-1.5 text-lg font-semibold text-ink">{selectedSource.title}</h2>
                    <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted">
                      <span>{selectedSource.frontmatterJson.originRef.label}</span>
                      {selectedSource.frontmatterJson.originRef.url ? (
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
              </>
            ) : <div className="empty grow"><span className="eyebrow">SOURCE / 资料正文</span><h2>选择一份资料查看内容</h2></div>}
          </section>
        </div>

        <section className="glass stack">
          <div className="import-row">
            <span className="import-icon" aria-hidden="true">
              <svg viewBox="0 0 24 24"><path d="M12 15V4m0 0L8 8m4-4 4 4M5 15v3a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-3"/></svg>
            </span>
            <div className="composer">
              <textarea rows={1} aria-label="抖音分享口令或链接" placeholder="粘贴抖音分享口令或视频链接…"
                value={shareInput} onChange={e => setShareInput(e.target.value)} />
              <button className="btn compact" onClick={() => setShareInput(SAMPLE_DOUYIN_INPUT)}>填入示例</button>
              <button className="btn dark" disabled={!session || submitting} onClick={() => void handleIngestSubmit(false)}>
                {submitting ? '提交中…' : '导入资料'}
              </button>
            </div>
          </div>
          <details className="source-options"><summary>导入选项</summary>
            <div className="stack">
              <div className="login-fields">
                <label>自定义标题<input className="input" placeholder="留空自动提取" value={titleHint} onChange={e => setTitleHint(e.target.value)}/></label>
                <label>截帧数<input className="input" type="number" min={1} max={8} value={maxKeyframes}
                  onChange={e => setMaxKeyframes(Math.max(1, Math.min(8, Number(e.target.value) || 4)))}/></label>
              </div>
              <div className="wrap">{DISPOSITION_OPTIONS.map(opt => (
                <button className="filter" key={opt.value} title={opt.hint}
                  aria-pressed={disposition === opt.value} onClick={() => setDisposition(opt.value)}>{opt.label}</button>
              ))}</div>
              <button className="btn self-start" disabled={!session || submitting} onClick={() => void handleIngestSubmit(true)}>
                同步解析
              </button>
            </div>
          </details>
        </section>
      </>}
      {session && statusNotice && <p className="notice" role="status">{statusNotice}{!showJobs &&
        <Link className="text-btn ml-2" to="/sources?view=jobs">查看进度 →</Link>}</p>}
      {session && errorNotice && <p className="notice error-text" role="alert">{errorNotice}</p>}
      <details className="glass source-options">
        <summary>插件状态与联调信息</summary>
        <div className="stack">
          {session && plugins.map(plugin => <div className="unit" key={plugin.pluginId}><h3>{plugin.displayName} · {plugin.ok ? '在线' : '降级'}</h3>
            <span className="caption muted">{plugin.mode} · {plugin.pluginId}</span>{plugin.detail && <p className="small">{plugin.detail}</p>}
          </div>)}
          {WORKBENCH_SLOTS.map(slot => <details className="unit" key={slot.id}><summary>{slot.label} · {slot.badge}</summary>
            <p className="small">{slot.description}</p><code className="caption">{slot.plannedContract}</code></details>)}
        </div>
      </details>
    </div>
  )
}
