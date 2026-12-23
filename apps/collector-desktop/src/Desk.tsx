import { invoke } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'
import { useEffect, useState, type ReactElement } from 'react'
import { BrandMark } from './brand.tsx'
import { errorMessage } from './capture.ts'
import { GitPanel } from './GitPanel.tsx'
import { Inbox } from './Inbox.tsx'
import { SettingsPanel, type Settings } from './SettingsPanel.tsx'

const pages = [
  { id: 'inbox', title: '收件箱' },
  { id: 'git', title: 'Git 采集' },
  { id: 'settings', title: '设置' },
] as const

type Page = typeof pages[number]['id']

export function Desk(): ReactElement {
  const [page, setPage] = useState<Page>('inbox')
  const [settings, setSettings] = useState<Settings | null>(null)
  const [error, setError] = useState('')

  useEffect(() => {
    let active = true
    let unlistenInbox: (() => void) | undefined
    let unlistenAuth: (() => void) | undefined
    void listen('show-inbox', () => { if (active) setPage('inbox') }, { target: 'main' }).then((stop) => {
      if (active) unlistenInbox = stop
      else stop()
    }).catch(() => {
      if (active) setError('无法响应浮窗和托盘的页面切换。仍可在左侧打开收件箱。')
    })
    void listen('auth-changed', () => {
      if (!active) return
      void invoke<Settings>('get_settings').then((value) => {
        if (active) setSettings(value)
      }).catch((cause: unknown) => {
        if (active) setError(errorMessage(cause))
      })
    }, { target: 'main' }).then((stop) => {
      if (active) unlistenAuth = stop
      else stop()
    }).catch(() => undefined)
    return () => { active = false; unlistenInbox?.(); unlistenAuth?.() }
  }, [])

  useEffect(() => {
    let active = true
    void invoke<Settings>('get_settings').then((value) => {
      if (active) setSettings(value)
    }).catch((cause: unknown) => {
      if (active) setError(errorMessage(cause))
    })
    return () => { active = false }
  }, [])

  return (
    <div className="desk">
      <aside className="rail">
        <div className="brand"><BrandMark /><strong>知枝采集</strong></div>
        <nav aria-label="采集器页面">
          {pages.map(({ id, title }) => (
            <button key={id} type="button" aria-current={page === id ? 'page' : undefined} onClick={() => setPage(id)}>{title}</button>
          ))}
        </nav>
        <button
          type="button"
          className="rail-auth"
          onClick={() => setPage('settings')}
          title="前往设置管理知枝账号登录"
        >
          {settings?.tokenConfigured
            ? `已登录 · ${settings.accountLabel || '知枝账号'}`
            : '未登录 · 点击网页登录'}
        </button>
        <span className="rail-note">本机工作台 · 关闭窗口仅隐藏至托盘</span>
      </aside>
      <main className="workspace">
        {error ? <p role="alert" className="error">{error}</p> : null}
        <div hidden={page !== 'inbox'}><Inbox onSettings={() => setPage('settings')} /></div>
        <div hidden={page !== 'git'}><GitPanel settings={settings} onSettings={() => setPage('settings')} /></div>
        <div hidden={page !== 'settings'}>
          {settings ? <SettingsPanel settings={settings} onSave={setSettings} /> : <p>{error ? '请退出并重开采集器。' : '正在读取设置…'}</p>}
        </div>
      </main>
    </div>
  )
}
