import { invoke } from '@tauri-apps/api/core'
import { useEffect, useRef, useState, type ReactElement } from 'react'
import { errorMessage } from './capture.ts'

interface SettingsInput {
  readonly floatingEnabled: boolean
  readonly apiUrl: string
  readonly siteUrl: string
  readonly defaultAlias: string
  readonly autoUpload: boolean
  readonly uploadOnDrop: boolean
}

export interface Settings {
  readonly input: SettingsInput
  readonly gitPath: string | null
  readonly tokenConfigured: boolean
  readonly accountLabel: string | null
  readonly gitGeneration: number
}

interface SettingsProps {
  readonly settings: Settings
  readonly onSave: (value: Settings) => void
}

export function SettingsPanel({ settings, onSave }: SettingsProps): ReactElement {
  const [draft, setDraft] = useState(settings.input)
  const [busy, setBusy] = useState(false)
  const [waitingWebLogin, setWaitingWebLogin] = useState(false)
  const [authFingerprint, setAuthFingerprint] = useState('')
  const [notice, setNotice] = useState('')
  const [error, setError] = useState('')
  const working = useRef(false)
  const tokenInput = useRef<HTMLInputElement>(null)
  const target = settings.input.apiUrl
  const changedTarget = draft.apiUrl !== target
  const canAuthenticate = target !== '' && !changedTarget

  useEffect(() => {
    if (settings.tokenConfigured && waitingWebLogin) {
      setWaitingWebLogin(false)
      setNotice(`已通过网页登录知枝${settings.accountLabel ? `（${settings.accountLabel}）` : ''}，Git 采集与拖拽上传均已就绪。`)
    }
  }, [settings.tokenConfigured, settings.accountLabel, waitingWebLogin])

  useEffect(() => {
    if (!notice) return
    const timer = window.setTimeout(() => setNotice(''), 5000)
    return () => window.clearTimeout(timer)
  }, [notice])

  async function run(action: () => Promise<void>): Promise<void> {
    if (working.current) return
    working.current = true
    setBusy(true)
    setError('')
    setNotice('')
    try {
      await action()
    } catch (cause) {
      setError(errorMessage(cause))
    } finally {
      working.current = false
      setBusy(false)
    }
  }

  async function setManualToken(token: string | null): Promise<void> {
    await invoke('set_collector_token', { target, token })
    onSave(await invoke<Settings>('get_settings'))
    setWaitingWebLogin(false)
    setNotice(
      token === null
        ? '已清除本地保存的采集令牌。'
        : '统一采集令牌已保存，Git 采集与拖拽上传共用此令牌。',
    )
  }

  return (
    <section className="page" aria-labelledby="settings-title">
      <header className="page-head"><div><h1 id="settings-title">设置</h1><p>管理悬浮卡片、知枝网页登录和本机 Git。收件箱无需登录。</p></div></header>
      {notice || error ? (
        <div className="settings-feedback">
          {notice ? <p className="hint path" role="status">{notice}</p> : null}
          {error ? <p className="error path" role="alert">{error}</p> : null}
        </div>
      ) : null}
      <form className="stack settings-sheet" onSubmit={(event) => {
        event.preventDefault()
        void run(async () => {
          const saved = await invoke<Settings>('save_settings', { input: draft })
          setDraft(saved.input)
          onSave(saved)
          setWaitingWebLogin(false)
          setNotice('设置已保存。')
        })
      }}>
        <fieldset disabled={busy} className="stack">
          <legend>桌面入口</legend>
          <label className="check"><input type="checkbox" checked={draft.floatingEnabled} onChange={event => setDraft({ ...draft, floatingEnabled: event.currentTarget.checked })} /> 启动时显示置顶悬浮卡片</label>
          <p className="hint">保存后立即生效。平时以紧凑胶囊显示，拖到屏幕左／右／上边缘会自动贴边隐藏，鼠标靠近时自动滑出。关闭主窗口只会隐藏到系统托盘／菜单栏。</p>
        </fieldset>
        <fieldset disabled={busy} className="stack">
          <legend>知枝连接</legend>
          <label>API 地址 <span className="hint">（可选）</span><input value={draft.apiUrl} maxLength={1024} placeholder="https://zhizhi.example" onChange={event => setDraft({ ...draft, apiUrl: event.currentTarget.value })} /></label>
          <label>网页地址 <span className="hint">（与 API 地址不同时填写）</span><input value={draft.siteUrl} maxLength={1024} placeholder="https://knowledge.example" onChange={event => setDraft({ ...draft, siteUrl: event.currentTarget.value })} /></label>
          <p className="hint">远程地址须用 HTTPS；本机回环或私有局域网 IP 可用 HTTP，仅限可信网络。</p>
        </fieldset>
        <fieldset disabled={busy} className="stack">
          <legend>本地上传</legend>
          <label className="check">
            <input type="checkbox" checked={draft.uploadOnDrop} onChange={event => setDraft({ ...draft, uploadOnDrop: event.currentTarget.checked })} />
            拖入文字或文件后自动上传到知枝
          </label>
          <p className="hint">开启后，主窗口与悬浮窗新收集的资料会先保存在本机收件箱，再自动上传并生成知枝来源草稿。超过 10 MiB 的资料只保存在本机。</p>
        </fieldset>
        <fieldset disabled={busy} className="stack">
          <legend>Git 采集</legend>
          <label>默认项目别名
            <input value={draft.defaultAlias} maxLength={120}
              onChange={event => setDraft({ ...draft, defaultAlias: event.currentTarget.value })} />
          </label>
          <p className="hint">未设置时使用所选仓库的目录名；可在生成预览前修改。</p>
          <label className="check">
            <input type="checkbox" checked={draft.autoUpload} onChange={event => setDraft({ ...draft, autoUpload: event.currentTarget.checked })} />
            启用批量上传（确认后发送）
          </label>
          <p className="hint">开启后可在 Git 页勾选多个仓库，点「采集并上传」，在确认页核对目标与提交范围后再逐个发送。</p>
        </fieldset>
        <div className="actions">
          <button type="submit" disabled={busy}>保存设置</button>
          <button className="quiet-button" type="button" disabled={busy || !target} onClick={() => {
            void run(async () => { await invoke('open_service_page', { page: 'health' }) })
          }}>查看服务状态</button>
          <button className="quiet-button" type="button" disabled={busy || !(target || settings.input.siteUrl)} onClick={() => {
            void run(async () => { await invoke('open_service_page', { page: 'sources' }) })
          }}>打开知枝来源页</button>
        </div>
      </form>

      <section className="stack settings-sheet" aria-labelledby="collector-auth">
        <h2 id="collector-auth">知枝账号登录</h2>
        <p className="hint path" role="status">
          {target
            ? `已保存的 API：${target}。${settings.tokenConfigured
              ? `已登录${settings.accountLabel ? `（${settings.accountLabel}）` : ''}，Git 采集与拖拽上传共用统一采集凭据，重启后保持登录。`
              : '当前未登录。'}`
            : '请先在上方填写并保存知枝 API 地址。'}
        </p>
        {changedTarget ? <p className="hint">请先保存修改后的 API 地址，再进行登录。</p> : null}
        {waitingWebLogin ? (
          <p className="hint" role="status">已在默认浏览器打开知枝授权页，请在网页中登录并点击「授权并登录桌面采集器」。授权前请核对网页显示的授权指纹与这里一致：{authFingerprint}</p>
        ) : null}
        <div className="actions">
          <button
            type="button"
            disabled={busy || !canAuthenticate}
            onClick={() => {
              void run(async () => {
                setAuthFingerprint(await invoke<string>('start_web_login'))
                setWaitingWebLogin(true)
                setNotice('已在浏览器打开知枝登录页，请在网页中确认授权。')
              })
            }}
          >
            {settings.tokenConfigured ? '重新通过网页登录' : '打开网页登录'}
          </button>
          {waitingWebLogin ? (
            <button
              className="quiet-button"
              type="button"
              disabled={busy}
              onClick={() => {
                void run(async () => {
                  await invoke('cancel_web_login')
                  setWaitingWebLogin(false)
                  setNotice('已取消等待网页登录。')
                })
              }}
            >
              取消等待
            </button>
          ) : null}
          {settings.tokenConfigured ? (
            <button
              className="danger-button"
              type="button"
              disabled={busy}
              onClick={() => {
                void run(async () => {
                  await invoke('logout_collector')
                  onSave(await invoke<Settings>('get_settings'))
                  setWaitingWebLogin(false)
                  setNotice('已退出登录并清除本机凭据。')
                })
              }}
            >
              退出登录
            </button>
          ) : null}
        </div>
        <details className="advanced-token">
          <summary className="hint">高级：手动粘贴统一采集令牌</summary>
          <form className="stack" style={{ marginTop: '0.6rem' }} onSubmit={(event) => {
            event.preventDefault()
            const field = tokenInput.current
            if (!field || !canAuthenticate || working.current) return
            const token = field.value.trim()
            field.value = ''
            void run(() => setManualToken(token))
          }}>
            <p className="hint" id="manual-token-help">如果当前环境无法使用浏览器回调，也可在知枝网页「知识来源 → 桌面采集 → 管理采集令牌」手动创建后粘贴于此。</p>
            <label htmlFor="manual-token-input">
              统一采集令牌（zzpat_ 开头）
              <input
                key={target}
                id="manual-token-input"
                ref={tokenInput}
                type="&#112;assword"
                autoComplete="off"
                autoCapitalize="off"
                spellCheck={false}
                maxLength={128}
                required
                disabled={busy || !canAuthenticate}
                aria-describedby="manual-token-help"
              />
            </label>
            <div className="actions">
              <button className="quiet-button" type="submit" disabled={busy || !canAuthenticate}>保存令牌</button>
              <button className="quiet-button" type="button" disabled={busy || !settings.tokenConfigured} onClick={() => {
                if (tokenInput.current) tokenInput.current.value = ''
                void run(() => setManualToken(null))
              }}>清除令牌</button>
            </div>
          </form>
        </details>
      </section>

      <section className="stack settings-sheet" aria-labelledby="git-installation">
        <h2 id="git-installation">Git 采集 · 本机 Git 程序</h2>
        <p className="hint path">{settings.gitPath ?? '自动查找可信的本机 Git 安装。建议 Git 2.45 或更新版本。'}</p>
        <div className="actions">
          <button className="quiet-button" type="button" disabled={busy} onClick={() => {
            void run(async () => {
              if (await invoke<string | null>('choose_git')) {
                onSave(await invoke<Settings>('get_settings'))
                setNotice('已保存兼容的 Git 程序。')
              }
            })
          }}>选择 Git 程序</button>
          <button className="quiet-button" type="button" disabled={busy || !settings.gitPath} onClick={() => {
            void run(async () => {
              await invoke('clear_git')
              onSave(await invoke<Settings>('get_settings'))
              setNotice('已恢复自动查找。')
            })
          }}>恢复自动查找</button>
          <button className="quiet-button" type="button" disabled={busy} onClick={() => {
            void run(async () => { setNotice(`Git 可用：${await invoke<string>('check_git')}`) })
          }}>检查 Git</button>
        </div>
      </section>
    </section>
  )
}
