import { useCallback, useEffect, useRef, useState } from 'react'
import { Link, Navigate, Outlet, useOutletContext, useSearchParams } from 'react-router'
import { ZhizhiApiClient, ZhizhiApiError, type AuthSession } from '@zhizhi/client-core'

const SESSION_STORAGE_KEY = 'zhizhi_web_auth_session_v1'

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

interface SourceAccount {
  api: ZhizhiApiClient
  session: AuthSession | null
  updateSession: (next: AuthSession | null) => void
  shareInput: string
  setShareInput: (text: string) => void
}

export function SourceAccountLayout() {
  const [api] = useState(() => new ZhizhiApiClient())
  const [session, setSession] = useState(loadStoredSession)
  const [shareInput, setShareInput] = useState('')
  const updateSession = useCallback((next: AuthSession | null) => {
    setSession(next)
    try {
      if (next) window.localStorage.setItem(SESSION_STORAGE_KEY, JSON.stringify(next))
      else window.localStorage.removeItem(SESSION_STORAGE_KEY)
    } catch (_err) {
      // The mounted workspace keeps its session when browser storage is unavailable.
    }
  }, [])
  return <Outlet context={{ api, session, updateSession, shareInput, setShareInput } satisfies SourceAccount}/>
}

export function useSourceAccount() {
  return useOutletContext<SourceAccount>()
}

export function LoginRedirect() {
  const [params] = useSearchParams()
  return <Navigate to={params.get('view') === 'jobs' ? '/settings?from=jobs' : '/settings?from=sources'} replace/>
}

export function SettingsPage() {
  const { session, updateSession, setShareInput } = useSourceAccount()
  const [params] = useSearchParams()
  const from = params.get('from')
  const returnTo = from === 'jobs' ? '/sources?view=jobs' : '/sources'
  const hasReturn = from === 'sources' || from === 'jobs'

  if (session && hasReturn) return <Navigate to={returnTo} replace/>
  return <>
    <h1>设置</h1>
    <section className="glass stack settings-account" aria-labelledby="account-heading">
      <h2 id="account-heading">账号与会话</h2>
      {session ? <>
        <div className="unit"><span className="small muted">当前账号</span><p>{session.user.displayName}</p></div>
        <button className="btn compact self-start" onClick={() => {
          setShareInput('')
          updateSession(null)
        }}>切换账号</button>
      </> : <LoginForm/>}
      {hasReturn && <Link className="text-btn self-start" to={returnTo} replace>← 返回{from === 'jobs' ? '后台任务' : '知识来源'}</Link>}
    </section>
  </>
}

export function LoginForm() {
  const { api, updateSession } = useSourceAccount()
  const [email, setEmail] = useState('dev@zhizhi.local')
  const [displayName, setDisplayName] = useState('本地测试账号')
  const [password, setPassword] = useState('zhizhi123456')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const active = useRef(false)
  useEffect(() => {
    active.current = true
    return () => { active.current = false }
  }, [])

  async function submit() {
    setBusy(true)
    setError(null)
    try {
      let next: AuthSession
      try {
        next = await api.login({ email: email.trim(), password })
      } catch (err) {
        if (!(err instanceof ZhizhiApiError && err.status === 401)) throw err
        if (!active.current) return
        next = await api.register({ email: email.trim(), displayName: displayName.trim() || '本地测试账号', password })
      }
      if (active.current) updateSession(next)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  return <form className="stack" onSubmit={(event) => {
    event.preventDefault()
    void submit()
  }}>
    <label>邮箱<input type="email" className="input" autoComplete="username" required value={email} onChange={e => setEmail(e.target.value)}/></label>
    <label>昵称<input className="input" autoComplete="nickname" value={displayName} onChange={e => setDisplayName(e.target.value)}/></label>
    <label>密码<input className="input" type="password" autoComplete="current-password" required minLength={8}
      value={password} onChange={e => setPassword(e.target.value)}/></label>
    {error && <p className="error-text" role="alert">{error}</p>}
    <button className="btn dark self-start" disabled={busy}>{busy ? '认证中…' : '一键登录 / 注册'}</button>
  </form>
}
