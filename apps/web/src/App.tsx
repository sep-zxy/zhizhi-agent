import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { Link, NavLink, Navigate, Route, Routes, useLocation, useNavigate } from 'react-router'
import { ChatPage } from './ChatPage.tsx'
import { DesktopAuthPage } from './DesktopAuthPage.tsx'
import { FloatingAssistant } from './FloatingAssistant.tsx'
import { HomePage, SearchPage, WikiPage, WrongBookPage } from './KnowledgePages.tsx'
import { MapPage } from './MapPage.tsx'
import { SourcesScenePage } from './SourcesPage.tsx'
import { LoginRedirect, SettingsPage, SourceAccountLayout } from './SourceAccount.tsx'
import { playWorkspaceEntry } from './workspaceEntry.ts'

const pages = [
  { to: '/', label: '首页', short: '首页' },
  { to: '/sources', label: '知识来源', short: '来源' },
  { to: '/wiki', label: '知识库', short: '知识库' },
  { to: '/map', label: '知识地图', short: '地图' },
]

function Navigation({ mobile = false }: { mobile?: boolean }) {
  const { pathname } = useLocation()
  return <nav className={mobile ? 'bottom-nav' : 'main-nav'} aria-label={mobile ? '移动端主导航' : '主导航'}>
    {pages.map(page => <Link key={page.to} className="nav-pill" to={page.to}
      aria-current={(page.to === pathname || (page.to === '/wiki' && pathname === '/wrong-book')) ? 'page' : undefined}>
      {mobile ? page.short : page.label}
    </Link>)}
  </nav>
}

export function App() {
  const navigate = useNavigate()
  const location = useLocation()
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
    <div className="app-shell" data-bottom-nav={bottomNav || undefined}>
      <header className="topbar">
        <Link to="/" className="brand" aria-label="知枝，返回首页">
          <img className="logo" src="/brand/navigation.svg" width="32" height="32" alt=""/>
        </Link>
        <div className="nav-slot" ref={navSlot}><Navigation/></div>
        <div className="top-actions">
          {location.pathname === '/chat' && <button className="assistant-orb" aria-label="聚焦提问输入框"
            onClick={() => main.current?.querySelector('input')?.focus()}/>}
          <NavLink className="icon-btn" to="/search" aria-label="全局搜索" title="全局搜索（Ctrl / ⌘ K）">
            <svg width="18" height="18" viewBox="0 0 24 24" aria-hidden="true"><circle cx="10.8" cy="10.8" r="6.8"/><path d="m16 16 4.5 4.5"/></svg>
          </NavLink>
          <Link className="btn jobs-btn" to="/sources?view=jobs"><span aria-hidden="true" className="task-dot"/>后台任务</Link>
          <NavLink className="btn compact settings-link" to="/settings">设置</NavLink>
        </div>
      </header>
      <main ref={main} aria-label="工作区">
        <Routes>
          <Route path="/" element={<HomePage/>}/>
          <Route path="/chat" element={<ChatPage/>}/>
          <Route element={<SourceAccountLayout/>}>
            <Route path="/sources" element={<SourcesScenePage/>}/>
            <Route path="/settings" element={<SettingsPage/>}/>
            <Route path="/login" element={<LoginRedirect/>}/>
            <Route path="/desktop-auth" element={<DesktopAuthPage/>}/>
          </Route>
          <Route path="/map" element={<MapPage key={location.search}/>}/>
          <Route path="/wiki" element={<WikiPage/>}/>
          <Route path="/search" element={<SearchPage/>}/>
          <Route path="/wrong-book" element={<WrongBookPage/>}/>
          <Route path="*" element={<Navigate to="/sources" replace/>}/>
        </Routes>
      </main>
    </div>
    {bottomNav && <Navigation mobile/>}
    {location.pathname !== '/chat' && <FloatingAssistant key={location.key}/>}
  </>
}
