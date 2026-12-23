import { useRef, useState, type ReactElement } from 'react'
import { useSearchParams } from 'react-router'
import { ZhizhiApiError } from '@zhizhi/client-core'
import { LoginForm, useSourceAccount } from './SourceAccount.tsx'

const STATE_PATTERN = /^[A-Za-z0-9_-]{16,128}$/

function parseLoopbackPort(raw: string | null): number | null {
  if (!raw || !/^\d{4,5}$/.test(raw)) return null
  const port = Number(raw)
  return Number.isInteger(port) && port >= 1024 && port <= 65535 ? port : null
}

export function DesktopAuthPage(): ReactElement {
  const { api, session, updateSession, setShareInput } = useSourceAccount()
  const [params] = useSearchParams()
  const port = parseLoopbackPort(params.get('port'))
  const state = params.get('state') ?? ''
  const validRequest = port !== null && STATE_PATTERN.test(state)

  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const formRef = useRef<HTMLFormElement>(null)
  const tokenInputRef = useRef<HTMLInputElement>(null)
  const accountInputRef = useRef<HTMLInputElement>(null)

  async function authorize(): Promise<void> {
    if (!session || !validRequest || busy) return
    setBusy(true)
    setError(null)
    try {
      const { token } = await api.createGitCollectorPat(session.accessToken, {
        name: '桌面采集器',
        scope: 'collector:ingest',
        expiresInDays: 90,
      })
      if (tokenInputRef.current) tokenInputRef.current.value = token
      if (accountInputRef.current) accountInputRef.current.value = session.user.displayName
      formRef.current?.submit()
    } catch (err) {
      if (err instanceof ZhizhiApiError && err.status === 401) {
        updateSession(null)
        setError('网页登录会话已失效，请重新登录。')
      } else {
        setError('签发桌面采集令牌失败，请稍后重试。')
      }
      setBusy(false)
    }
  }

  if (!validRequest) {
    return (
      <section className="glass stack settings-account" aria-labelledby="desktop-auth-heading">
        <h1 id="desktop-auth-heading">桌面采集器登录</h1>
        <p className="error-text" role="alert">回调参数无效或已过期，请回到知枝桌面采集器重新点击「打开网页登录」。</p>
      </section>
    )
  }

  return (
    <section className="glass stack settings-account" aria-labelledby="desktop-auth-heading">
      <h1 id="desktop-auth-heading">授权知枝桌面采集器</h1>
      <p className="small muted">
        授权后将自动签发一枚统一采集令牌（支持 Git 采集与拖拽上传），并安全回传给本机知枝桌面采集器，无需手动复制粘贴。
      </p>
      {session ? (
        <>
          <div className="unit">
            <span className="small muted">当前登录账号</span>
            <p>{session.user.displayName}</p>
          </div>
          {error ? <p className="error-text" role="alert">{error}</p> : null}
          <div className="row gap-2">
            <button
              type="button"
              className="btn dark"
              disabled={busy}
              onClick={() => void authorize()}
            >
              {busy ? '正在授权并跳转…' : '授权并登录桌面采集器'}
            </button>
            <button
              type="button"
              className="btn compact"
              disabled={busy}
              onClick={() => {
                setShareInput('')
                updateSession(null)
              }}
            >
              切换账号
            </button>
          </div>
          <form
            ref={formRef}
            method="POST"
            action={`http://127.0.0.1:${port}/callback`}
            hidden
          >
            <input type="hidden" name="state" value={state} />
            <input ref={tokenInputRef} type="hidden" name="token" value="" />
            <input ref={accountInputRef} type="hidden" name="account" value="" />
          </form>
        </>
      ) : (
        <>
          <p className="small muted">请先登录你的知枝账号，登录后即可一键授权桌面采集器。</p>
          <LoginForm />
        </>
      )}
    </section>
  )
}
