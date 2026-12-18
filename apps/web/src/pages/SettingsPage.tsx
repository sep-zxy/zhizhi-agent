import { useEffect, useState, type ReactElement } from 'react'
import QRCode from 'qrcode'
import type { AuthSession, ZhizhiApiClient } from '@zhizhi/client-core'
import type { ApiKeySummary, BilibiliPoll, BilibiliStatus, ModelKeyInput, ModelKeyScene } from '@zhizhi/contracts'
import { Feedback, GlassPanel, PillButton, SegmentTab, StatusTag, TextButton, TextField } from '../components/ui/index.tsx'
import { errorMessage } from '../format.ts'

interface SettingsProps {
  readonly api: ZhizhiApiClient
  readonly session: AuthSession | null
  readonly onSessionChange: (session: AuthSession | null) => void
}

function AccountPanel({ api, session, onSessionChange }: SettingsProps): ReactElement {
  const [mode, setMode] = useState<'login' | 'register'>('login')
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [displayName, setDisplayName] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  async function submit(): Promise<void> {
    setBusy(true)
    setError(null)
    try {
      const next = mode === 'login'
        ? await api.login({ email: email.trim(), password })
        : await api.register({ email: email.trim(), password, displayName: displayName.trim() })
      setPassword('')
      onSessionChange(next)
    } catch (reason) {
      setError(errorMessage(reason))
    } finally {
      setBusy(false)
    }
  }

  return <GlassPanel className="zz-stack">
    <h2>账号与会话</h2>
    {session ? <>
      <div className="zz-unit zz-stack"><h3>{session.user.displayName}</h3><StatusTag status="review">已登录</StatusTag></div>
      <p className="zz-muted zz-small">你的知识卡、资料和任务按账号保存。</p>
      <div><PillButton variant="ghost" onClick={() => onSessionChange(null)}>退出登录</PillButton></div>
    </> : <SegmentTab label="账号操作" active={mode} onChange={setMode}
      items={[{ id: 'login', label: '登录' }, { id: 'register', label: '注册账号' }]}>
      <form className="zz-stack" onSubmit={(event) => { event.preventDefault(); void submit() }}>
        {error && <Feedback tone="error">{error}</Feedback>}
        <TextField label="邮箱" type="email" autoComplete="username" value={email}
          onChange={event => setEmail(event.target.value)} required disabled={busy} />
        {mode === 'register' && <TextField label="显示名称" autoComplete="nickname" value={displayName}
          onChange={event => setDisplayName(event.target.value)} required maxLength={60} disabled={busy} />}
        <TextField label="密码" type="password" autoComplete={mode === 'register' ? 'new-password' : 'current-password'}
          value={password} onChange={event => setPassword(event.target.value)} required minLength={mode === 'register' ? 8 : 1}
          maxLength={mode === 'register' ? 128 : undefined} disabled={busy} />
        <PillButton type="submit" loadingLabel={busy ? '正在提交…' : undefined}>{mode === 'login' ? '登录' : '创建账号'}</PillButton>
      </form>
    </SegmentTab>}
  </GlassPanel>
}

const sceneLabels: Record<ModelKeyScene, string> = { main_loop: '主对话模型', sub_loop: '资料整理模型', quiz_gen: '练习生成模型' }
const modelScenes = ['main_loop', 'sub_loop', 'quiz_gen'] as const

function ModelPanel({ api, token }: { readonly api: ZhizhiApiClient; readonly token: string }): ReactElement {
  const [entries, setEntries] = useState<ApiKeySummary[]>([])
  const [scene, setScene] = useState<ModelKeyScene>('main_loop')
  const [provider, setProvider] = useState('deepseek')
  const [modelId, setModelId] = useState('deepseek-chat')
  const [baseUrl, setBaseUrl] = useState('')
  const [apiKey, setApiKey] = useState('')
  const [busy, setBusy] = useState<'save' | 'test' | 'delete' | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [refreshVersion, setRefreshVersion] = useState(0)
  const current = entries.find(entry => entry.scene === scene)

  useEffect(() => {
    let active = true
    void api.listApiKeys(token).then((result) => {
      if (active) {
        setEntries(result)
        const initial = result.find(entry => entry.scene === 'main_loop')
        if (initial) {
          setProvider(initial.provider)
          setModelId(initial.modelId)
          setBaseUrl(initial.baseUrl ?? '')
        }
        setError(null)
      }
    }).catch((reason: unknown) => {
      if (active) setError(errorMessage(reason))
    }).finally(() => {
      if (active) setLoading(false)
    })
    return () => { active = false }
  }, [api, token, refreshVersion])

  function selectScene(next: ModelKeyScene): void {
    const entry = entries.find(item => item.scene === next)
    setScene(next)
    setProvider(entry?.provider ?? 'deepseek')
    setModelId(entry?.modelId ?? 'deepseek-chat')
    setBaseUrl(entry?.baseUrl ?? '')
    setApiKey('')
    setError(null)
    setNotice(null)
  }

  async function perform(operation: 'save' | 'test' | 'delete'): Promise<void> {
    setBusy(operation)
    setError(null)
    setNotice(null)
    try {
      if (operation === 'delete') {
        await api.deleteApiKey(token, scene)
        setEntries(items => items.filter(item => item.scene !== scene))
        setApiKey('')
        setNotice('已清除这个场景的模型配置。')
      } else {
        const input: ModelKeyInput = {
          scene, provider: provider.trim(), modelId: modelId.trim(), apiKey: apiKey.trim(),
          ...(baseUrl.trim() ? { baseUrl: baseUrl.trim() } : {}),
        }
        if (operation === 'test') {
          await api.testApiKey(token, input)
          setNotice('连接测试通过。')
        } else {
          const saved = await api.putApiKey(token, input)
          setEntries(items => [...items.filter(item => item.scene !== saved.scene), saved])
          setApiKey('')
          setNotice('模型配置已保存。')
        }
      }
    } catch (reason) {
      setError(errorMessage(reason))
    } finally {
      setBusy(null)
    }
  }

  return <GlassPanel className="zz-stack"><h2>服务与模型连接</h2>
    {error && <Feedback tone="error">{error}</Feedback>}
    {notice && <Feedback tone="success">{notice}</Feedback>}
    {loading && <p className="zz-muted zz-small">正在读取模型配置…</p>}
    <form className="zz-stack" onSubmit={(event) => { event.preventDefault(); void perform('save') }}>
      <label className="zz-field">模型场景
        <select className="zz-field-control" value={scene} disabled={loading || busy !== null}
          onChange={event => selectScene(modelScenes.find(item => item === event.target.value) ?? 'main_loop')}>
          {modelScenes.map(item => <option key={item} value={item}>{sceneLabels[item]}</option>)}
        </select>
      </label>
      <div><StatusTag status={current ? 'review' : 'neutral'}>{current ? '已配置' : '使用服务默认配置'}</StatusTag></div>
      <TextField label="模型提供商" value={provider} onChange={event => setProvider(event.target.value)}
        placeholder="deepseek / openai" required pattern="[a-zA-Z0-9_-]{1,50}" disabled={loading || busy !== null} />
      <TextField label="模型 ID" value={modelId} onChange={event => setModelId(event.target.value)} required
        disabled={loading || busy !== null} />
      <TextField label="自定义服务地址（可选）" type="url" value={baseUrl} onChange={event => setBaseUrl(event.target.value)}
        description="自定义地址需由管理员在 ZHIZHI_MODEL_BASE_URLS 中登记域名。"
        disabled={loading || busy !== null} />
      <TextField label="API Key" type="password" autoComplete="off" value={apiKey} onChange={event => setApiKey(event.target.value)}
        description={current ? '更新配置或测试连接时，请重新输入密钥。' : '密钥由服务端加密保存。'}
        required disabled={loading || busy !== null} />
      <div className="zz-row">
        <PillButton type="submit" disabled={loading || busy !== null} loadingLabel={busy === 'save' ? '保存中…' : undefined}>保存配置</PillButton>
        <PillButton variant="ghost" disabled={loading || busy !== null || !apiKey.trim() || !provider.trim() || !modelId.trim()}
          onClick={() => void perform('test')}>{busy === 'test' ? '测试中…' : '测试连接'}</PillButton>
      </div>
      {current && <TextButton disabled={loading || busy !== null} onClick={() => void perform('delete')}>
        {busy === 'delete' ? '清除中…' : '清除当前配置'}
      </TextButton>}
    </form>
    <TextButton disabled={loading || busy !== null} onClick={() => {
      setLoading(true)
      selectScene('main_loop')
      setRefreshVersion(value => value + 1)
    }}>重新读取配置</TextButton>
  </GlassPanel>
}

const qrLabels: Record<BilibiliPoll['status'], string> = {
  waiting: '请使用哔哩哔哩 App 扫描二维码',
  scanned: '已扫描，请在哔哩哔哩 App 中确认登录',
  confirmed: '已成功绑定 B 站账号',
  expired: '二维码已过期，请重新生成',
}

function BilibiliPanel({ api, token }: { readonly api: ZhizhiApiClient; readonly token: string }): ReactElement {
  const [status, setStatus] = useState<BilibiliStatus | null>(null)
  const [qr, setQr] = useState<{ readonly key: string; readonly image: string } | null>(null)
  const [pollStatus, setPollStatus] = useState<BilibiliPoll['status']>('waiting')
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [refreshVersion, setRefreshVersion] = useState(0)

  useEffect(() => {
    let active = true
    void api.getBilibiliStatus(token).then((result) => {
      if (active) setStatus(result)
    }).catch((reason: unknown) => {
      if (active) setError(errorMessage(reason))
    })
    return () => { active = false }
  }, [api, token, refreshVersion])

  useEffect(() => {
    if (!qr) return
    const key = qr.key
    let active = true
    let timer: number | undefined
    async function poll(): Promise<void> {
      try {
        const result = await api.pollBilibiliQrCode(token, key)
        if (!active) return
        setPollStatus(result.status)
        setError(null)
        if (result.status === 'confirmed') {
          setStatus({ connected: true, ...(result.dedeUserId ? { dedeUserId: result.dedeUserId } : {}) })
          setQr(null)
        } else if (result.status !== 'expired') timer = window.setTimeout(() => void poll(), 2500)
      } catch (reason) {
        if (active) setError(errorMessage(reason, '扫码状态读取失败，请重新生成二维码'))
      }
    }
    void poll()
    return () => {
      active = false
      window.clearTimeout(timer)
    }
  }, [api, token, qr])

  async function generate(): Promise<void> {
    setBusy(true)
    setError(null)
    setQr(null)
    try {
      const response = await api.createBilibiliQrCode(token)
      const image = await QRCode.toDataURL(response.url, { width: 260, margin: 2, errorCorrectionLevel: 'M' })
      setPollStatus('waiting')
      setQr({ key: response.qrcodeKey, image })
    } catch (reason) {
      setError(errorMessage(reason))
    } finally {
      setBusy(false)
    }
  }

  async function disconnect(): Promise<void> {
    setBusy(true)
    setError(null)
    setQr(null)
    try {
      await api.disconnectBilibili(token)
      setStatus({ connected: false })
    } catch (reason) {
      setError(errorMessage(reason))
    } finally {
      setBusy(false)
    }
  }

  return <GlassPanel className="zz-stack"><h2>B 站账号绑定</h2>
    <p className="zz-muted zz-small">扫码绑定后，可使用当前账号获取视频字幕。</p>
    {error && <Feedback tone="error">{error}</Feedback>}
    <div><StatusTag status={status?.connected ? 'review' : 'neutral'}>
      {status ? status.connected ? '已绑定' : '未绑定' : '正在读取绑定状态…'}
    </StatusTag></div>
    {status?.dedeUserId && <p className="zz-small zz-muted">账号 UID {status.dedeUserId}</p>}
    {qr && <>
      <img className="zz-qr" src={qr.image} alt="使用哔哩哔哩 App 扫描此二维码绑定账号" />
      <p className="zz-small" role="status">{qrLabels[pollStatus]}</p>
    </>}
    <div className="zz-row">
      {status?.connected ? <PillButton variant="ghost" disabled={busy} onClick={() => void disconnect()}>解除绑定</PillButton>
        : <PillButton disabled={busy} loadingLabel={busy ? '生成中…' : undefined} onClick={() => void generate()}>
          {qr ? '重新生成二维码' : '扫码绑定'}
        </PillButton>}
      {qr && <TextButton onClick={() => setQr(null)}>停止扫码</TextButton>}
      {!status && error && <TextButton onClick={() => {
        setError(null)
        setRefreshVersion(value => value + 1)
      }}>重新读取状态</TextButton>}
    </div>
  </GlassPanel>
}

function QuizPreferences({ api, token }: { readonly api: ZhizhiApiClient; readonly token: string }) {
  const [enabled, setEnabled] = useState<boolean>()
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState('')
  useEffect(() => {
    let active = true
    void api.getQuizSettings(token).then((settings) => {
      if (active) setEnabled(settings.autoQuizOnSave)
    }).catch((reason: unknown) => {
      if (active) setFailure(errorMessage(reason))
    })
    return () => { active = false }
  }, [api, token])
  return <GlassPanel className="zz-stack">
    <h2>练习偏好</h2>
    <label className="zz-row">
      <input type="checkbox" checked={enabled === true} disabled={busy || enabled === undefined} onChange={(event) => {
        setBusy(true)
        setFailure('')
        void api.updateQuizSettings(token, event.target.checked).then(settings => setEnabled(settings.autoQuizOnSave))
          .catch((reason: unknown) => setFailure(errorMessage(reason))).finally(() => setBusy(false))
      }} />保存知识卡时自动出题
    </label>
    <p className="zz-small zz-muted">新卡默认生成两道选择题，分别练习理解和应用。也可以在卡片里手动出题。</p>
    {failure && <Feedback tone="error">{failure}</Feedback>}
  </GlassPanel>
}

export function SettingsPage(props: SettingsProps): ReactElement {
  return <div className="zz-page">
    <header className="hero"><div><div className="eyebrow">SETTINGS / 知枝</div><h1>账号与设置</h1></div></header>
    <div className="zz-settings">
      <div className="zz-stack">
        <AccountPanel {...props} />
        {props.session && <QuizPreferences api={props.api} token={props.session.accessToken} />}
      </div>
      {props.session ? <>
        <ModelPanel api={props.api} token={props.session.accessToken} />
        <BilibiliPanel api={props.api} token={props.session.accessToken} />
      </> : <GlassPanel className="zz-stack"><h2>模型与来源连接</h2><Feedback>登录后可配置模型并绑定 B 站账号。</Feedback></GlassPanel>}
    </div>
  </div>
}
