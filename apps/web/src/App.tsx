import { lazy, Suspense, type ReactElement, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { Link, NavLink, Navigate, Route, Routes, useLocation, useNavigate } from 'react-router'
import { ZhizhiApiClient, type AuthSession, type ClientJobItem } from '@zhizhi/client-core'
import { ChatWorkbench, type GuestDraft } from './components/business/ChatWorkbench.tsx'
import { isActiveJob, TaskCenter } from './components/business/TaskCenter.tsx'
import { Feedback, Icon } from './components/ui/index.tsx'
import { errorMessage } from './format.ts'
import { useSession } from './useSession.ts'
import { FloatingAssistant } from './FloatingAssistant.tsx'
import { MapPage } from './MapPage.tsx'
import { playWorkspaceEntry } from './workspaceEntry.ts'

const api = new ZhizhiApiClient()
const SourcesScenePage = lazy(() => import('./SourcesPage.tsx').then(module => ({ default: module.SourcesScenePage })))
const SettingsPage = lazy(() => import('./pages/SettingsPage.tsx').then(module => ({ default: module.SettingsPage })))
const WikiPage = lazy(() => import('./pages/WikiPage.tsx').then(module => ({ default: module.WikiPage })))
const WikiCardPage = lazy(() => import('./pages/WikiCardPage.tsx').then(module => ({ default: module.WikiCardPage })))
const SearchPage = lazy(() => import('./KnowledgePages.tsx').then(module => ({ default: module.SearchPage })))
const WrongBookPage = lazy(() => import('./KnowledgePages.tsx').then(module => ({ default: module.WrongBookPage })))

const pages = [
  { to: '/', label: '首页', icon: 'home' as const, short: '首页' },
  { to: '/sources', label: '知识来源', icon: 'sources' as const, short: '来源' },
  { to: '/wiki', label: '知识库', icon: 'wiki' as const, short: '知识库' },
  { to: '/map', label: '知识地图', icon: 'map' as const, short: '地图' },
]

function Navigation({ mobile = false }: { mobile?: boolean }) {
  const { pathname } = useLocation()
  return <nav className={mobile ? 'bottom-nav' : 'main-nav'} aria-label={mobile ? '移动端主导航' : '主导航'}>
    {pages.map(page => <Link key={page.to} className="nav-pill" to={page.to}
      aria-current={(page.to === pathname || (page.to === '/' && pathname === '/chat') ||
        (page.to === '/wiki' && (pathname === '/wrong-book' || pathname.startsWith('/wiki/')))) ? 'page' : undefined}>
      <Icon name={page.icon}/>{mobile ? page.short : page.label}
    </Link>)}
  </nav>
}

function Workspace({ session, onSessionChange, guestDraft, onGuestDraft }: {
  readonly guestDraft: GuestDraft | null
  readonly onGuestDraft: (draft: GuestDraft | null) => void
  readonly session: AuthSession | null
  readonly onSessionChange: (session: AuthSession | null) => void
}): ReactElement {
  const navigate = useNavigate()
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
        const result = await api.listJobs(accessToken, 'progress')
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

  const params = new URLSearchParams(location.search)
  const overlay = params.get('view') === 'jobs'
  const jobsParams = new URLSearchParams(params)
  jobsParams.set('view', 'jobs')
  const common = { api, session }
  const workspace = { ...common, jobs, guestDraft, onGuestDraft, onJobsChanged: () => setRefreshVersion(value => value + 1) }
  const main = useRef<HTMLElement>(null)
  const initialLocation = useRef<string | null>(location.key)
  const navSlot = useRef<HTMLDivElement>(null)
  const [bottomNav, setBottomNav] = useState<boolean>()
  const navigationReady = bottomNav !== undefined

  useLayoutEffect(() => {
    const slot = navSlot.current
    const nav = slot?.firstElementChild
    if (!slot || !nav) return

    const updatePlacement = () => {
      setBottomNav(nav.getBoundingClientRect().width > slot.getBoundingClientRect().width)
    }
    updatePlacement()
    const observer = new ResizeObserver(updatePlacement)
    observer.observe(slot)
    observer.observe(nav)
    return () => observer.disconnect()
  }, [])

  useLayoutEffect(() => {
    if (initialLocation.current !== location.key) {
      initialLocation.current = null
      return
    }
    if (navigationReady && main.current) return playWorkspaceEntry(main.current)
  }, [location.key, navigationReady])

  useEffect(() => {
    window.scrollTo(0, 0)
  }, [location.pathname])

  useEffect(() => {
    function search(event: KeyboardEvent) {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k') {
        event.preventDefault()
        void navigate('/search')
      }
    }
    window.addEventListener('keydown', search)
    return () => window.removeEventListener('keydown', search)
  }, [navigate])

  return <>
    <a className="zz-skip zz-pill zz-pill--primary" href="#main-content">跳到主要内容</a>
    <div className="app-shell" data-bottom-nav={bottomNav || undefined}>
      <header className="topbar">
        <Link to="/" className="brand" aria-label="知枝，返回首页">
          <img className="logo" src="/brand/navigation.svg" width="32" height="32" alt=""/><span>知枝</span>
        </Link>
        <div className="nav-slot" ref={navSlot}><Navigation/></div>
        <div className="top-actions">
          <NavLink className="icon-btn" to="/search" aria-label="全局搜索" title="全局搜索（Ctrl / ⌘ K）">
            <svg width="18" height="18" viewBox="0 0 24 24" aria-hidden="true"><circle cx="10.8" cy="10.8" r="6.8"/><path d="m16 16 4.5 4.5"/></svg>
          </NavLink>
          <Link className="btn jobs-btn" to={`?${jobsParams}`} aria-label={`后台任务，${activeCount} 个进行中`}>
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round">
              <path d="M10 5h11m-11 7h11m-11 7h11M2 5l2 2 3-4M2 12l2 2 3-4"/><circle cx="4.5" cy="19" r="1" />
            </svg>
            <span>后台任务</span>{activeCount > 0 && <b>{activeCount}</b>}
          </Link>
          <NavLink className="btn compact settings-link" to="/settings" aria-label={session ? '账号与设置' : '登录'}>
            {session ? <Icon name="settings"/> : '登录'}
          </NavLink>
        </div>
      </header>
      <main id="main-content" tabIndex={-1} ref={main} aria-label="工作区">
        <Suspense fallback={<Feedback>正在打开页面…</Feedback>}>
          <Routes>
            <Route path="/" element={<ChatWorkbench {...workspace} />} />
            <Route path="/chat" element={<ChatWorkbench key={params.get('q')} {...workspace} askFirst initialQuestion={params.get('q') ?? ''} />} />
            <Route path="/sources" element={<SourcesScenePage {...workspace} />} />
            <Route path="/settings" element={<SettingsPage {...common} onSessionChange={onSessionChange} />} />
            <Route path="/login" element={<Navigate to="/settings" replace />} />
            <Route path="/map" element={<MapPage {...common} />} />
            <Route path="/wiki" element={<WikiPage {...common} />} />
            <Route path="/wiki/cards/:id" element={<WikiCardPage {...common} />} />
            <Route path="/search" element={<SearchPage {...common} />} />
            <Route path="/wrong-book" element={<WrongBookPage {...common} />} />
            <Route path="*" element={<Navigate to="/" replace />} />
          </Routes>
        </Suspense>
      </main>
    </div>
    {bottomNav && <Navigation mobile/>}
    {location.pathname !== '/chat' && location.pathname !== '/' && <FloatingAssistant key={location.key} {...workspace} />}
    {overlay && <TaskCenter onClose={() => {
      params.delete('view')
      void navigate({ search: params.toString() }, { replace: true })
    }} jobs={jobs} signedIn={Boolean(session)} onAction={actOnJob} error={jobsError} loading={jobsLoading} />}
  </>
}

export function App(): ReactElement {
  const [session, setSession] = useSession()
  const [guestDraft, setGuestDraft] = useState<GuestDraft | null>(null)
  const navigate = useNavigate()
  return <Workspace key={session?.accessToken ?? 'guest'} session={session}
    guestDraft={guestDraft} onGuestDraft={setGuestDraft}
    onSessionChange={(next) => {
      if (!next) setGuestDraft(null)
      setSession(next)
      if (next && guestDraft) void navigate('/', { replace: true })
    }} />
}
