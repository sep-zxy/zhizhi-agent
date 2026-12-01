import { lazy, Suspense, useEffect, useState, type ReactElement } from 'react'
import { Link, Navigate, Route, Routes, useLocation } from 'react-router'
import { ZhizhiApiClient, type AuthSession, type ClientJobItem } from '@zhizhi/client-core'
import { ChatWorkbench } from './components/business/ChatWorkbench.tsx'
import { isActiveJob, TaskCenter } from './components/business/TaskCenter.tsx'
import { Dialog, Feedback, GlassPanel, Icon, NavPill, PillButton, RoundIconButton } from './components/ui/index.tsx'
import { errorMessage } from './format.ts'
import { useSession } from './useSession.ts'

const api = new ZhizhiApiClient()
const SourcesScenePage = lazy(() => import('./SourcesPage.tsx').then(module => ({ default: module.SourcesScenePage })))
const SettingsPage = lazy(() => import('./pages/SettingsPage.tsx').then(module => ({ default: module.SettingsPage })))
const WikiCardPage = lazy(() => import('./pages/WikiCardPage.tsx').then(module => ({ default: module.WikiCardPage })))
const navigation = [
  { to: '/', label: '首页', icon: 'home' },
  { to: '/sources', label: '知识来源', icon: 'sources' },
  { to: '/wiki', label: '知识库', icon: 'wiki' },
  { to: '/map', label: '知识地图', icon: 'map' },
] as const

function Placeholder({ title, description }: { readonly title: string; readonly description: string }): ReactElement {
  return <div className="zz-page">
    <div className="zz-hero"><h1>{title}</h1></div>
    <GlassPanel className="zz-stack"><Feedback>{description}</Feedback>
      <Link className="zz-inline-link" to="/sources">前往知识来源</Link>
    </GlassPanel>
  </div>
}

function Workspace({ session, onSessionChange }: {
  readonly session: AuthSession | null
  readonly onSessionChange: (session: AuthSession | null) => void
}): ReactElement {
  const [overlay, setOverlay] = useState<'chat' | 'search' | 'tasks' | null>(null)
  const [jobs, setJobs] = useState<ClientJobItem[]>([])
  const [jobsError, setJobsError] = useState<string | null>(null)
  const [jobsLoading, setJobsLoading] = useState(Boolean(session))
  const [refreshVersion, setRefreshVersion] = useState(0)
  const location = useLocation()
  const token = session?.accessToken
  const activeCount = jobs.filter(job => isActiveJob(job.status)).length

  useEffect(() => {
    if (!token) return
    const accessToken = token
    let active = true
    let timer: number | undefined
    async function refresh(): Promise<void> {
      try {
        const result = await api.listJobs(accessToken)
        if (active) {
          setJobs(result)
          setJobsError(null)
        }
      } catch (error) {
        if (active) setJobsError(errorMessage(error))
      } finally {
        if (active) {
          setJobsLoading(false)
          timer = window.setTimeout(() => void refresh(), 4000)
        }
      }
    }
    void refresh()
    return () => {
      active = false
      window.clearTimeout(timer)
    }
  }, [token, refreshVersion])

  useEffect(() => {
    function onKeyDown(event: KeyboardEvent): void {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k') {
        event.preventDefault()
        setOverlay('search')
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [])

  async function actOnJob(job: ClientJobItem, operation: 'retry' | 'cancel'): Promise<void> {
    if (!token) return
    try {
      if (operation === 'retry') await api.retryJob(token, job.id)
      else await api.cancelJob(token, job.id)
      setJobsError(null)
      setRefreshVersion(value => value + 1)
    } catch (error) {
      setJobsError(errorMessage(error))
    }
  }

  return <>
    <a className="zz-skip zz-pill zz-pill--primary" href="#main-content">跳到主要内容</a>
    <div className="zz-shell">
      <header className="zz-topbar">
        <Link className="zz-brand" to="/" aria-label="知枝，返回首页">
          <span className="zz-brand-mark">枝</span>
          <span>知枝<span className="zz-brand-sub">ZHIZHI</span></span>
        </Link>
        <nav className="zz-nav-glass" aria-label="主导航">
          {navigation.map(item => <NavPill key={item.to} {...item} />)}
        </nav>
        <div className="zz-actions">
          <PillButton variant="ghost" className="zz-desktop-action" aria-expanded={overlay === 'chat'}
            aria-controls="ai-panel" onClick={() => setOverlay('chat')}>AI 助手</PillButton>
          <RoundIconButton icon="search" label="全局搜索（Ctrl / ⌘ K）" onClick={() => setOverlay('search')} />
          <PillButton variant="ghost" onClick={() => setOverlay('tasks')} aria-label={`后台任务，${activeCount} 个进行中`}>
            <span className="zz-dot" aria-hidden="true" /><span>任务 {activeCount}</span>
          </PillButton>
          <Link to="/settings" className={`zz-icon-button zz-icon-button--${location.pathname === '/settings' ? 'dark' : 'light'}`}
            aria-label="账号与设置" title="账号与设置"><Icon name="settings" /></Link>
        </div>
      </header>
      <main id="main-content" tabIndex={-1}>
        <Suspense fallback={<Feedback>正在打开页面…</Feedback>}>
          <Routes>
            <Route path="/" element={<div className="zz-page">
              <div className="zz-hero"><h1>让知识，从一份资料开始</h1><p className="zz-muted">收藏来源，整理理解，逐步建立自己的知识库。</p></div>
              <GlassPanel className="zz-stack">
                <h2>{session ? `${session.user.displayName}，欢迎回来` : '欢迎来到知枝'}</h2>
                <p>导入视频链接或本地文档，预览整理结果，再挑选值得保存的知识卡。</p>
                <div className="zz-row"><Link className="zz-pill zz-pill--primary" to="/sources">导入与整理资料</Link>
                  {!session && <Link className="zz-pill zz-pill--ghost" to="/settings">登录账号</Link>}</div>
              </GlassPanel>
            </div>} />
            <Route path="/sources" element={<SourcesScenePage api={api} session={session} jobs={jobs}
              onJobsChanged={() => setRefreshVersion(value => value + 1)} />} />
            <Route path="/settings" element={<SettingsPage api={api} session={session} onSessionChange={onSessionChange} />} />
            <Route path="/chat" element={<ChatWorkbench showSlots />} />
            <Route path="/search" element={<Placeholder title="全局搜索" description="搜索页面正在准备中。" />} />
            <Route path="/wiki" element={<Placeholder title="知识库" description="知识卡浏览页面正在准备中。来源工作台已支持保存知识卡。" />} />
            <Route path="/wiki/cards/:id" element={<WikiCardPage api={api} session={session} />} />
            <Route path="/map" element={<Placeholder title="知识地图" description="知识地图页面正在准备中。" />} />
            <Route path="/wrong-book" element={<Placeholder title="错题本" description="错题记录页面正在准备中。" />} />
            <Route path="*" element={<Navigate to="/sources" replace />} />
          </Routes>
        </Suspense>
      </main>
    </div>
    <PillButton className="zz-floating" variant="primary" aria-expanded={overlay === 'chat'}
      aria-controls="ai-panel" onClick={() => setOverlay('chat')}><Icon name="chat" />AI 助手</PillButton>
    <Dialog open={overlay === 'chat'} onClose={() => setOverlay(null)} title="AI 助手">
      <div id="ai-panel" className="zz-stack"><Feedback>当前提供本地对话演示。</Feedback><ChatWorkbench /></div>
    </Dialog>
    <Dialog open={overlay === 'search'} onClose={() => setOverlay(null)} title="全局搜索">
      <Feedback>搜索页面正在准备中，可在知识来源中按类型浏览已导入的资料。</Feedback>
    </Dialog>
    {overlay === 'tasks' && <TaskCenter onClose={() => setOverlay(null)} jobs={jobs} signedIn={Boolean(session)}
      onAction={actOnJob} error={jobsError} loading={jobsLoading} />}
  </>
}

export function App(): ReactElement {
  const [session, setSession] = useSession()
  return <Workspace key={session?.accessToken ?? 'guest'} session={session} onSessionChange={setSession} />
}
