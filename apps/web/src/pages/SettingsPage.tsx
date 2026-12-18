import { useEffect, useState, type ReactElement } from 'react'
import QRCode from 'qrcode'
import type { AuthSession, ZhizhiApiClient } from '@zhizhi/client-core'
import type { ApiKeySummary, BilibiliPoll, BilibiliStatus, ModelKeyInput, ModelKeyScene } from '@zhizhi/contracts'
import { Feedback, GlassPanel, Icon, PillButton, SegmentTab, StatusTag, TextButton, TextField } from '../components/ui/index.tsx'
import { errorMessage } from '../format.ts'
import { Mascot } from '../Mascot.tsx'
import './settings.css'

interface SettingsProps {
  readonly api: ZhizhiApiClient
  readonly session: AuthSession | null
  readonly onSessionChange: (session: AuthSession | null) => void
}

const lineIcons = {
  model: 'M7.5 5.5h9a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2h-9a2 2 0 0 1-2-2v-9a2 2 0 0 1 2-2ZM9 2v3.5M15 2v3.5M9 18.5V22m6-3.5V22M2 9h3.5M2 15h3.5M18.5 9H22m-3.5 6H22M9.5 9.5h5v5h-5z',
  quiz: 'M8 4H6a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V6a2 2 0 0 0-2-2h-2M8 3h8v4H8zM8.5 14l2.5 2.5 5-6',
  bili: 'M4.5 7h15A2.5 2.5 0 0 1 22 9.5v8a2.5 2.5 0 0 1-2.5 2.5h-15A2.5 2.5 0 0 1 2 17.5v-8A2.5 2.5 0 0 1 4.5 7ZM7 3l3.5 4M17 3l-3.5 4M8 12v3m8-3v3',
  exit: 'M10 4H5a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h5M9 12h12m-5-5 5 5-5 5',
  refresh: 'M20 9a8.2 8.2 0 1 0-.8 8M20 4v5h-5',
  show: 'M2 12S6 5 12 5s10 7 10 7-4 7-10 7S2 12 2 12ZM15 12a3 3 0 1 1-6 0 3 3 0 1 1 6 0Z',
  hide: 'M3 3l18 18M9 5.5A10 10 0 0 1 12 5c6 0 10 7 10 7a20 20 0 0 1-3 4M6 7.2A22 22 0 0 0 2 12s4 7 10 7a10 10 0 0 0 5-1.4M10 10a3 3 0 0 0 4 4',
}

function SettingsIcon({ name }: { readonly name: keyof typeof lineIcons }) {
  return <svg width="20" height="20" viewBox="0 0 24 24" fill="none" aria-hidden="true"
    stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
    <path d={lineIcons[name]} />
  </svg>
}

function AccountPanel({ api, onSessionChange }: SettingsProps): ReactElement {
  const [mode, setMode] = useState<'login' | 'register'>('login')
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [showPassword, setShowPassword] = useState(false)
  const [displayName, setDisplayName] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  async function submit(): Promise<void> {
    if (busy) return
    if (mode === 'register' && !displayName.trim()) {
      setError('请输入显示名称。')
      return
    }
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

  const registering = mode === 'register'
  return <section className="settings-page settings-auth" aria-labelledby="account-heading">
    <div className="auth-sheet">
      <div className="auth-picture" aria-hidden="true">
        <div className="auth-figure"><Mascot /></div>
      </div>
      <div className="auth-form">
        <div className="eyebrow">ZHIZHI / 知枝</div>
        <h1 id="account-heading">{registering ? '创建知枝账号' : '欢迎回来'}</h1>
        <p className="muted">{registering ? '把读到的内容整理成知识卡。' : '登录后查看你的资料和知识卡。'}</p>
        <SegmentTab label="账号操作" active={mode} onChange={(next) => {
          if (busy || next === mode) return
          setError(null)
          setShowPassword(false)
          setPassword('')
          setMode(next)
        }}
        items={[{ id: 'login', label: '登录' }, { id: 'register', label: '注册账号' }]}>
          <form className="zz-stack" onSubmit={(event) => {
            event.preventDefault()
            void submit()
          }}>
            <TextField label="邮箱" type="email" autoComplete="username" value={email} placeholder="请输入邮箱地址"
              onChange={event => setEmail(event.target.value)} required disabled={busy} />
            {registering && <TextField label="显示名称" autoComplete="nickname" value={displayName} placeholder="希望知枝怎么称呼你？"
              onChange={event => setDisplayName(event.target.value)} required maxLength={60} disabled={busy} />}
            <div className="auth-password">
              <TextField label="密码" type={showPassword ? 'text' : 'password'} autoComplete={registering ? 'new-password' : 'current-password'}
                value={password} onChange={event => setPassword(event.target.value)} required minLength={registering ? 8 : 1}
                placeholder={registering ? '8 到 128 个字符' : '请输入密码'} maxLength={registering ? 128 : undefined} disabled={busy} />
              <button type="button" className="settings-icon-action" aria-label={showPassword ? '隐藏密码' : '显示密码'}
                onClick={() => setShowPassword(value => !value)}>
                <SettingsIcon name={showPassword ? 'hide' : 'show'} />
              </button>
            </div>
            {error && <Feedback tone="error">{error}</Feedback>}
            <PillButton type="submit" loadingLabel={busy ? '正在提交…' : undefined}>
              {registering ? '创建账号' : '登录'}<Icon name="arrow" />
            </PillButton>
          </form>
        </SegmentTab>
      </div>
    </div>
  </section>
}

const modelScenes = [
  { id: 'main_loop', label: '主对话' },
  { id: 'sub_loop', label: '资料整理' },
  { id: 'quiz_gen', label: '练习生成' },
] as const
const sceneDescriptions: Record<ModelKeyScene, string> = {
  main_loop: '在对话里回答问题，查找和引用你的知识卡。',
  sub_loop: '整理原文，生成完整导读和候选知识卡。',
  quiz_gen: '根据知识卡生成练习题，帮助你巩固理解。',
}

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
  const [confirmDelete, setConfirmDelete] = useState(false)
  const [loadFailure, setLoadFailure] = useState<string | null>(null)
  const current = entries.find(entry => entry.scene === scene)

  useEffect(() => {
    let active = true
    void api.listApiKeys(token).then((result) => {
      if (active) {
        setEntries(result)
        selectScene('main_loop', result)
        setLoadFailure(null)
      }
    }).catch((reason: unknown) => {
      if (active) setLoadFailure(errorMessage(reason))
    }).finally(() => {
      if (active) setLoading(false)
    })
    return () => { active = false }
  }, [api, token, refreshVersion])

  function selectScene(next: ModelKeyScene, options: readonly ApiKeySummary[] = entries): void {
    const entry = options.find(item => item.scene === next)
    setConfirmDelete(false)
    setScene(next)
    setProvider(entry?.provider ?? 'deepseek')
    setModelId(entry?.modelId ?? 'deepseek-chat')
    setBaseUrl(entry?.baseUrl ?? '')
    setApiKey('')
    setError(null)
    setNotice(null)
  }

  async function perform(operation: 'save' | 'test' | 'delete'): Promise<void> {
    if (busy || loading || loadFailure) return
    setBusy(operation)
    setConfirmDelete(false)
    setError(null)
    setNotice(null)
    try {
      if (operation === 'delete') {
        await api.deleteApiKey(token, scene)
        setEntries(items => items.filter(item => item.scene !== scene))
        selectScene(scene, [])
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

  const locked = busy !== null || loading
  function reload(): void {
    setLoading(true)
    setLoadFailure(null)
    selectScene('main_loop')
    setRefreshVersion(value => value + 1)
  }

  return <GlassPanel className="settings-panel settings-model">
    <div className="settings-section-head">
      <h2><SettingsIcon name="model" />服务与模型连接</h2>
      <button type="button" className="settings-icon-action" disabled={locked} aria-label="重新读取配置" title="重新读取配置" onClick={reload}>
        <SettingsIcon name="refresh" />
      </button>
    </div>
    {loading ? <p className="muted small" role="status">正在读取模型配置…</p>
      : loadFailure ? <Feedback tone="error">{loadFailure}<TextButton onClick={reload}>重试</TextButton></Feedback>
        : <SegmentTab label="模型场景" items={modelScenes} active={scene} onChange={(next) => {
          if (!locked && next !== scene) selectScene(next)
        }}>
          <form className="settings-model-form" onChange={() => {
            setNotice(null)
            setError(null)
            setConfirmDelete(false)
          }} onSubmit={(event) => {
            event.preventDefault()
            if (!confirmDelete) void perform('save')
          }}>
            <div className="settings-scene-note">
              <StatusTag status={current ? 'review' : 'neutral'}>{current ? '已配置' : '服务默认'}</StatusTag>
              <p className="small muted">{sceneDescriptions[scene]}</p>
            </div>
            <div className="settings-model-pair">
              <TextField label="模型提供商" value={provider} onChange={event => setProvider(event.target.value)}
                placeholder="deepseek / openai" required pattern="[a-zA-Z0-9_\-]{1,50}" disabled={locked} />
              <TextField label="模型 ID" value={modelId} onChange={event => setModelId(event.target.value)}
                required maxLength={150} disabled={locked} />
            </div>
            <TextField label="API Key" type="password" autoComplete="off" value={apiKey} onChange={event => setApiKey(event.target.value)}
              placeholder={current ? '已保存，输入新密钥可更新' : '请输入模型服务的密钥'}
              description={current ? '更新配置或测试连接时，请重新输入密钥。' : '密钥由服务端加密保存。'}
              maxLength={4096} required disabled={locked} />
            <details className="settings-endpoint" key={scene} open={Boolean(current?.baseUrl)}>
              <summary>自定义服务地址{baseUrl.trim() ? '' : '（可选）'}</summary>
              <TextField label="服务地址" type="url" value={baseUrl} onChange={event => setBaseUrl(event.target.value)}
                placeholder="留空使用提供商地址" description="自定义地址的域名需由管理员预先登记。" maxLength={500} disabled={locked} />
            </details>
            {error && <Feedback tone="error">{error}</Feedback>}
            {notice && <div role="status"><Feedback tone="success">{notice}</Feedback></div>}
            {confirmDelete ? <div className="settings-inline-confirm">
              <p className="small">清除后，这个场景将使用服务默认配置。</p>
              <TextButton onClick={() => setConfirmDelete(false)}>取消</TextButton>
              <TextButton className="settings-remove" onClick={() => void perform('delete')}>确认清除</TextButton>
            </div> : <div className="settings-actions">
              <PillButton type="submit" disabled={locked} loadingLabel={busy === 'save' ? '保存中…' : undefined}>保存配置</PillButton>
              <PillButton variant="ghost" disabled={locked || !apiKey.trim() || !provider.trim() || !modelId.trim()}
                onClick={() => void perform('test')}>{busy === 'test' ? '测试中…' : '测试连接'}</PillButton>
              {current && <TextButton className="settings-remove" disabled={locked} onClick={() => setConfirmDelete(true)}>
                {busy === 'delete' ? '清除中…' : '清除当前配置'}
              </TextButton>}
            </div>}
          </form>
        </SegmentTab>}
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
  const [confirmDisconnect, setConfirmDisconnect] = useState(false)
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
    setConfirmDisconnect(false)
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

  return <GlassPanel className="settings-panel settings-bili">
    <div className="settings-section-head">
      <h2><SettingsIcon name="bili" />B 站账号绑定</h2>
      {status && <StatusTag status={status.connected ? 'review' : 'neutral'}>{status.connected ? '已绑定' : '未绑定'}</StatusTag>}
    </div>
    <p className="zz-muted zz-small">{status?.connected ? '导入视频时，知枝会使用已绑定的账号获取可用字幕。' : '用哔哩哔哩 App 扫码绑定，方便导入视频时获取字幕。'}</p>
    {!status && !error && <p role="status" className="small muted">正在读取绑定状态…</p>}
    {error && <Feedback tone="error">{error}</Feedback>}
    {status?.dedeUserId && <p className="zz-small zz-muted">账号 UID {status.dedeUserId}</p>}
    {qr && <>
      <img className="zz-qr" src={qr.image} alt="使用哔哩哔哩 App 扫描此二维码绑定账号" />
      <p className="zz-small" role="status">{qrLabels[pollStatus]}</p>
    </>}
    <div className="zz-row">
      {status?.connected && (confirmDisconnect ? <>
        <TextButton onClick={() => setConfirmDisconnect(false)}>取消</TextButton>
        <TextButton className="settings-remove" onClick={() => void disconnect()}>确认解除绑定</TextButton>
      </> : <PillButton variant="ghost" disabled={busy} onClick={() => setConfirmDisconnect(true)}>
        {busy ? '解除中…' : '解除绑定'}
      </PillButton>)}
      {status && !status.connected && <PillButton variant="ghost" disabled={busy} loadingLabel={busy ? '生成中…' : undefined} onClick={() => void generate()}>
        <Icon name="link" />{qr ? '重新生成二维码' : '扫码绑定'}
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
  const [refreshVersion, setRefreshVersion] = useState(0)
  useEffect(() => {
    let active = true
    void api.getQuizSettings(token).then((settings) => {
      if (active) setEnabled(settings.autoQuizOnSave)
    }).catch((reason: unknown) => {
      if (active) setFailure(errorMessage(reason))
    })
    return () => { active = false }
  }, [api, token, refreshVersion])
  return <GlassPanel className="settings-panel settings-practice">
    <div className="settings-section-head">
      <h2><SettingsIcon name="quiz" />练习偏好</h2>
    </div>
    <label className="settings-toggle">
      <span>保存知识卡时自动出题</span>
      <input type="checkbox" role="switch" checked={enabled === true} disabled={busy || enabled === undefined}
        onChange={(event) => {
          setBusy(true)
          setFailure('')
          void api.updateQuizSettings(token, event.target.checked).then(settings => setEnabled(settings.autoQuizOnSave))
            .catch((reason: unknown) => setFailure(errorMessage(reason))).finally(() => setBusy(false))
        }} />
    </label>
    <p className="zz-small zz-muted">每张新卡生成两道选择题，分别练习理解和应用。关闭后仍可在卡片中手动出题。</p>
    {failure && <Feedback tone="error">{failure}
      {enabled === undefined && <TextButton onClick={() => {
        setFailure('')
        setRefreshVersion(value => value + 1)
      }}>重试</TextButton>}
    </Feedback>}
  </GlassPanel>
}

const settingsSections = [
  { id: 'model', label: '模型连接' },
  { id: 'bili', label: 'B 站绑定' },
  { id: 'quiz', label: '练习偏好' },
] as const

export function SettingsPage(props: SettingsProps): ReactElement {
  const { session, api, onSessionChange } = props
  const [section, setSection] = useState<typeof settingsSections[number]['id']>('model')
  if (!session) return <AccountPanel {...props} />
  return <div className="settings-page settings-dashboard">
    <header className="settings-heading">
      <h1>账号与设置</h1>
    </header>
    <GlassPanel className="settings-profile">
      <div className="settings-profile-figure"><Mascot /></div>
      <div className="settings-identity">
        <div className="zz-row">
          <h2>{session.user.displayName}</h2>
          <StatusTag status="review">已登录</StatusTag>
        </div>
        <p className="small muted">资料、知识卡和练习记录保存在当前账号下。</p>
      </div>
      <PillButton variant="ghost" onClick={() => onSessionChange(null)}><SettingsIcon name="exit" />退出登录</PillButton>
    </GlassPanel>
    <div className="settings-body">
      <nav aria-label="设置分区">
        {settingsSections.map(item => <button key={item.id} aria-pressed={section === item.id}
          onClick={() => setSection(item.id)}><SettingsIcon name={item.id}/>{item.label}<Icon name="arrow"/></button>)}
      </nav>
      <div hidden={section !== 'model'}><ModelPanel api={api} token={session.accessToken} /></div>
      {section === 'bili' && <BilibiliPanel api={api} token={session.accessToken} />}
      {section === 'quiz' && <QuizPreferences api={api} token={session.accessToken} />}
    </div>
  </div>
}
