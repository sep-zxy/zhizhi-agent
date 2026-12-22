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
  readonly uploadTokenConfigured: boolean
  readonly gitGeneration: number
}

interface SettingsProps {
  readonly settings: Settings
  readonly onSave: (value: Settings) => void
}

export function SettingsPanel({ settings, onSave }: SettingsProps): ReactElement {
  const [draft, setDraft] = useState(settings.input)
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState('')
  const [error, setError] = useState('')
  const working = useRef(false)
  const tokenInput = useRef<HTMLInputElement>(null)
  const uploadTokenInput = useRef<HTMLInputElement>(null)
  const target = settings.input.apiUrl
  const changedTarget = draft.apiUrl !== target
  const canSetToken = target !== '' && !changedTarget

  useEffect(() => {
    if (!notice) return
    const timer = window.setTimeout(() => setNotice(''), 4000)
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

  async function setToken(token: string | null): Promise<void> {
    await invoke('set_git_token', { target, token })
    onSave(await invoke<Settings>('get_settings'))
    setNotice(
      token === null
        ? '已清除本次会话的 Git 令牌。'
        : 'Git 令牌格式有效，已加入本次会话；是否有效或已过期会在首次上传时由服务端验证，上传前仍需确认。',
    )
  }

  async function setUploadToken(token: string | null): Promise<void> {
    await invoke('set_upload_token', { target, token })
    onSave(await invoke<Settings>('get_settings'))
    setNotice(
      token === null
        ? '已清除本次会话的上传令牌。'
        : '上传令牌格式有效，已加入本次会话；是否有效或已过期会在首次上传时由服务端验证。',
    )
  }

  return (
    <section className="page" aria-labelledby="settings-title">
      <header className="page-head"><div><h1 id="settings-title">设置</h1><p>管理悬浮卡片、知枝连接和本机 Git。收件箱无需登录。</p></div></header>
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
          setNotice('设置已保存。')
        })
      }}>
        <fieldset disabled={busy} className="stack">
          <legend>桌面入口</legend>
          <label className="check"><input type="checkbox" checked={draft.floatingEnabled} onChange={event => setDraft({ ...draft, floatingEnabled: event.currentTarget.checked })} /> 启动时显示置顶悬浮卡片</label>
          <p className="hint">保存后立即生效。关闭主窗口只会隐藏到系统托盘/菜单栏，不会退出；请从托盘/菜单栏选择「退出知枝采集」结束应用。</p>
        </fieldset>
        <fieldset disabled={busy} className="stack">
          <legend>知枝连接</legend>
          <label>API 地址 <span className="hint">（可选）</span><input value={draft.apiUrl} maxLength={1024} placeholder="https://zhizhi.example" onChange={event => setDraft({ ...draft, apiUrl: event.currentTarget.value })} /></label>
          <label>网页地址 <span className="hint">（与 API 地址不同时填写）</span><input value={draft.siteUrl} maxLength={1024} placeholder="https://knowledge.example" onChange={event => setDraft({ ...draft, siteUrl: event.currentTarget.value })} /></label>
          <p className="hint">远程地址须用 HTTPS；本机回环或私有局域网 IP 可用 HTTP，令牌与提交内容会明文传输，仅限可信网络。</p>
        </fieldset>
        <fieldset disabled={busy} className="stack">
          <legend>本地上传</legend>
          <label className="check">
            <input type="checkbox" checked={draft.uploadOnDrop} onChange={event => setDraft({ ...draft, uploadOnDrop: event.currentTarget.checked })} />
            拖入文字或文件后自动上传到知枝
          </label>
          <p className="hint">开启后，主窗口与悬浮窗新收集的资料会先保存在本机收件箱，再自动上传并生成知枝来源草稿。需要先配置下方的桌面上传令牌；超过 10 MiB 的资料只保存在本机。知识卡仍需在知枝网页确认保存。</p>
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
          <p className="hint">开启后可在 Git 页勾选多个仓库，点「采集并上传」，在确认页核对目标与提交范围后再逐个发送；不会自动发送，也不定时检查。收件箱资料不上传。</p>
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
      <form className="stack settings-sheet" aria-labelledby="git-token" onSubmit={(event) => {
        event.preventDefault()
        const field = tokenInput.current
        if (!field || !canSetToken || working.current) return
        const token = field.value.trim()
        field.value = ''
        void run(() => setToken(token))
      }}>
        <h2 id="git-token">知枝连接 · Git 采集令牌</h2>
        <p className="hint path" role="status">{target ? `已保存的 API：${target}。${settings.tokenConfigured ? '本次会话已配置令牌。' : '本次会话未配置令牌。'}` : '请先保存知枝 API 地址。'}</p>
        {changedTarget ? <p className="hint">请先保存修改后的 API 地址，再为它添加令牌。</p> : null}
        <p className="hint" id="git-token-help">在知枝网页的「知识来源 → Git 采集 → 管理采集令牌」创建。令牌只用于当前地址，退出或更换 API 地址后清除；输入只校验格式，首次上传时由服务端验证是否有效或已过期。</p>
        <label htmlFor="git-token-input">
          本次会话令牌
          <input
            key={target}
            id="git-token-input"
            ref={tokenInput}
            type="&#112;assword"
            autoComplete="off"
            autoCapitalize="off"
            spellCheck={false}
            maxLength={128}
            required
            disabled={busy || !canSetToken}
            aria-describedby="git-token-help"
          />
        </label>
        <div className="actions">
          <button type="submit" disabled={busy || !canSetToken}>使用令牌</button>
          <button className="quiet-button" type="button" disabled={busy || !settings.tokenConfigured} onClick={() => {
            if (tokenInput.current) tokenInput.current.value = ''
            void run(() => setToken(null))
          }}>清除令牌</button>
        </div>
      </form>
      <form className="stack settings-sheet" aria-labelledby="upload-token" onSubmit={(event) => {
        event.preventDefault()
        const field = uploadTokenInput.current
        if (!field || !canSetToken || working.current) return
        const token = field.value.trim()
        field.value = ''
        void run(() => setUploadToken(token))
      }}>
        <h2 id="upload-token">知枝连接 · 桌面上传令牌</h2>
        <p className="hint path" role="status">{target ? `已保存的 API：${target}。${settings.uploadTokenConfigured ? '本次会话已配置上传令牌。' : '本次会话未配置上传令牌。'}` : '请先保存知枝 API 地址。'}</p>
        {changedTarget ? <p className="hint">请先保存修改后的 API 地址，再为它添加令牌。</p> : null}
        <p className="hint" id="upload-token-help">在知枝网页的「知识来源 → 桌面采集 → 管理采集令牌」创建，用途选择「拖拽上传（text:ingest）」。该令牌与 Git 令牌互不通用，只用于当前地址；退出或更换 API 地址后清除。</p>
        <label htmlFor="upload-token-input">
          本次会话上传令牌
          <input
            key={`upload-${target}`}
            id="upload-token-input"
            ref={uploadTokenInput}
            type="&#112;assword"
            autoComplete="off"
            autoCapitalize="off"
            spellCheck={false}
            maxLength={128}
            required
            disabled={busy || !canSetToken}
            aria-describedby="upload-token-help"
          />
        </label>
        <div className="actions">
          <button type="submit" disabled={busy || !canSetToken}>使用上传令牌</button>
          <button className="quiet-button" type="button" disabled={busy || !settings.uploadTokenConfigured} onClick={() => {
            if (uploadTokenInput.current) uploadTokenInput.current.value = ''
            void run(() => setUploadToken(null))
          }}>清除上传令牌</button>
        </div>
      </form>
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
