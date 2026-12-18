import { useEffect, useEffectEvent, useRef, useState } from 'react'
import { Link } from 'react-router'
import type { AuthSession, ZhizhiApiClient } from '@zhizhi/client-core'
import type { WikiCardSummary } from '@zhizhi/contracts'
import { Icon } from '../components/ui/index.tsx'
import { errorMessage } from '../format.ts'

export interface WikiProps {
  api: ZhizhiApiClient
  session: AuthSession | null
}

export interface LibraryAccess {
  api: ZhizhiApiClient
  token: string
}

export const cardUrl = (id: WikiCardSummary['id']) => '/wiki/cards/' + encodeURIComponent(id)

export function LoginPrompt() {
  return <section className="glass wiki-welcome">
    <img src="/brand/avatar.svg" width="80" height="80" alt="知枝"/>
    <h1>把读过的，留在枝头。</h1>
    <p>登录后查看自己的知识库，回读来源、追问和练习。</p>
    <div className="wrap">
      <Link className="btn dark" to="/settings">登录或注册 <Icon name="arrow"/></Link>
      <Link className="btn" to="/chat">先去对话</Link>
    </div>
  </section>
}

export function useReading<T>(key: string, load: () => Promise<T>, delay = 0) {
  const [response, setResponse] = useState<{ key: string, data?: T, error?: string }>()
  const [revision, setRevision] = useState(0)
  const read = useEffectEvent(load)
  useEffect(() => {
    let current = true
    const timer = window.setTimeout(() => {
      void read().then((data) => {
        if (current) setResponse({ key, data })
      }).catch((reason: unknown) => {
        if (current) setResponse({ key, error: errorMessage(reason) })
      })
    }, delay)
    return () => {
      current = false
      window.clearTimeout(timer)
    }
  }, [key, revision, delay])
  const result = response?.key === key ? response : undefined
  return { data: result?.data, error: result?.error, refresh: () => setRevision(n => n + 1) }
}

export function ReadingStatus({ state }: { state: { error: string | undefined, refresh: () => void } }) {
  return state.error ? <div role="alert" className="unit error-text">
    {state.error}<button className="btn compact" onClick={state.refresh}>重新读取</button>
  </div> : <p role="status" className="muted small wiki-pending">正在读取…</p>
}

export function useAction() {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  async function run(action: () => Promise<void>) {
    if (busy) return
    setBusy(true)
    setError('')
    try {
      await action()
    } catch (reason) {
      setError(errorMessage(reason))
    } finally {
      setBusy(false)
    }
  }
  return { busy, run, failure: error && <p role="alert" className="error-text">{error}</p> }
}

export function LibraryTabs({ active }: { active: string }) {
  return <nav className="tabs wiki-tabs" aria-label="知识库分类">
    {([
      ['全部知识卡', '/wiki'], ['待学', '/wiki?tab=todos'], ['错题本', '/wrong-book'],
      ['练习记录', '/wiki?tab=history'], ['整理', '/wiki?tab=organize'],
    ] as const).map(([label, to]) => <Link key={to} to={to} className="tab" aria-current={active === label ? 'page' : undefined}>
      {label}
    </Link>)}
  </nav>
}


export function WikiConfirm({ label, message, busy, confirm, danger = true }: {
  label: string
  message: string | (() => Promise<string>)
  busy: boolean
  confirm: () => void
  danger?: boolean
}) {
  const dialog = useRef<HTMLDialogElement>(null)
  const [reason, setReason] = useState('')
  const check = useAction()
  return <>
    <button type="button" className={danger ? 'text-btn error-text' : 'btn compact'} disabled={busy || check.busy}
      onClick={() => void check.run(async () => {
        const text = typeof message === 'string' ? message : await message()
        setReason(text)
        dialog.current?.showModal()
      })}>{check.busy ? '正在确认影响…' : label}</button>
    {check.failure}
    <dialog ref={dialog} aria-label={label} className="wiki-confirm">
      <h2>{label}</h2>
      <p>{reason}</p>
      <div className="wrap">
        <button type="button" className="btn" onClick={() => dialog.current?.close()}>取消</button>
        <button type="button" className={danger ? 'btn wiki-destructive' : 'btn dark'} disabled={busy}
          onClick={() => {
            dialog.current?.close()
            confirm()
          }}>确认{label}</button>
      </div>
    </dialog>
  </>
}
