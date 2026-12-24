import { useRef, useState, type ReactElement } from 'react'
import { useSearchParams } from 'react-router'
import { ZhizhiApiError } from '@zhizhi/client-core'
import { LoginForm, useSourceAccount } from './SourceAccount.tsx'

const STATE_PATTERN = /^[A-Za-z0-9_-]{16,128}$/
const CHALLENGE_PATTERN = /^[A-Za-z0-9_-]{43}$/
// The desktop collector waits at most 3 minutes for the callback; a link
// older than that cannot belong to a live local session.
const MAX_LINK_AGE_SECONDS = 180

function parseLoopbackPort(raw: string | null): number | null {
  if (!raw || !/^\d{4,5}$/.test(raw)) return null
  const port = Number(raw)
  return Number.isInteger(port) && port >= 1024 && port <= 65535 ? port : null
}

function parseDeviceName(raw: string | null): string {
  const cleaned = (raw ?? '').replace(/[\p{Cc}\p{Cf}]/gu, '').trim().slice(0, 60)
  return cleaned || '本机设备'
}

function fingerprint(challenge: string): string {
  return challenge.slice(0, 8).replace(/(.{4})(.{4})/, '$1-$2').toUpperCase()
}

export function DesktopAuthPage(): ReactElement {
  const { api, session, updateSession, setShareInput } = useSourceAccount()
  const [params] = useSearchParams()
  const port = parseLoopbackPort(params.get('port'))
  const state = params.get('state') ?? ''
  const challenge = params.get('challenge') ?? ''
  const deviceName = parseDeviceName(params.get('device'))
  const startedAt = Number(params.get('started'))
  const nowSeconds = Math.floor(Date.now() / 1000)
  const fresh = Number.isInteger(startedAt)
    && startedAt <= nowSeconds + 30
    && nowSeconds - startedAt <= MAX_LINK_AGE_SECONDS
  const validRequest = port !== null && STATE_PATTERN.test(state) && CHALLENGE_PATTERN.test(challenge) && fresh

  const [busy, setBusy] = useState(false)
  const [confirmed, setConfirmed] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const formRef = useRef<HTMLFormElement>(null)
  const codeInputRef = useRef<HTMLInputElement>(null)
  const accountInputRef = useRef<HTMLInputElement>(null)

  async function authorize(): Promise<void> {
    if (!session || !validRequest || busy || !confirmed) return
    setBusy(true)
    setError(null)
    try {
      // Only a one-time code goes back to the loopback callback. The token
      // itself is minted later, when the desktop collector proves it holds
      // the verifier matching this challenge.
      const { code } = await api.authorizeDesktopCollector(session.accessToken, {
        challenge,
        deviceName,
      })
      if (codeInputRef.current) codeInputRef.current.value = code
      if (accountInputRef.current) accountInputRef.current.value = session.user.displayName
      formRef.current?.submit()
    } catch (err) {
      if (err instanceof ZhizhiApiError && err.status === 401) {
        updateSession(null)
        setError('网页登录会话已失效，请重新登录。')
      } else {
        setError('签发桌面采集授权码失败，请稍后重试。')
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
        只有当你刚刚在本机知枝桌面采集器里点击了「打开网页登录」时才继续。如果这个页面是别人发给你的链接，请直接关闭，不要授权。
      </p>
      <div className="unit">
        <span className="small muted">请求授权的应用与设备</span>
        <p>知枝桌面采集器（{deviceName}）</p>
      </div>
      <div className="unit">
        <span className="small muted">将授予的权限</span>
        <p>统一采集令牌（collector:ingest）：Git 采集与拖拽上传入库，有效期 90 天，可随时在设置中撤销。</p>
      </div>
      <div className="unit">
        <span className="small muted">本次授权指纹（应与桌面采集器显示一致）</span>
        <p>{fingerprint(challenge)}</p>
      </div>
      {session ? (
        <>
          <div className="unit">
            <span className="small muted">当前登录账号</span>
            <p>{session.user.displayName}</p>
          </div>
          <label className="small">
            <input
              type="checkbox"
              checked={confirmed}
              disabled={busy}
              onChange={event => setConfirmed(event.target.checked)}
            />
            {' '}我确认这是我刚刚在本机桌面采集器发起的登录，并同意授予上述权限。
          </label>
          {error ? <p className="error-text" role="alert">{error}</p> : null}
          <div className="row gap-2">
            <button
              type="button"
              className="btn dark"
              disabled={busy || !confirmed}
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
            <input ref={codeInputRef} type="hidden" name="code" value="" />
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
