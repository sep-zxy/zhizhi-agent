import { invoke } from '@tauri-apps/api/core'
import { useState, type ReactElement } from 'react'
import { errorMessage } from './capture.ts'

interface SettingsInput {
  readonly floatingEnabled: boolean
  readonly apiUrl: string
  readonly siteUrl: string
  readonly defaultAlias: string
}

export interface Settings {
  readonly input: SettingsInput
  readonly gitPath: string | null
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

  async function run(action: () => Promise<void>): Promise<void> {
    if (busy) return
    setBusy(true)
    setError('')
    setNotice('')
    try {
      await action()
    } catch (cause) {
      setError(errorMessage(cause))
    } finally {
      setBusy(false)
    }
  }

  return (
    <section className="page" aria-labelledby="settings-title">
      <header className="page-head"><div><h1 id="settings-title">设置</h1><p>管理桌面入口和本机 Git。收件箱无需登录。</p></div></header>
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
          <p className="hint">保存后立即生效。可从 Windows 托盘或 macOS 菜单栏随时隐藏或显示。</p>
        </fieldset>
        <fieldset disabled={busy} className="stack">
          <legend>Git 采集</legend>
          <label>默认项目别名<input value={draft.defaultAlias} maxLength={120} onChange={event => setDraft({ ...draft, defaultAlias: event.currentTarget.value })} /></label>
          <p className="hint">未设置时使用所选仓库的目录名；可在生成预览前修改。</p>
        </fieldset>
        <fieldset disabled={busy} className="stack">
          <legend>知枝服务</legend>
          <label>API 地址 <span className="hint">（可选）</span><input value={draft.apiUrl} maxLength={1024} placeholder="https://zhizhi.example" onChange={event => setDraft({ ...draft, apiUrl: event.currentTarget.value })} /></label>
          <label>网页地址 <span className="hint">（与 API 地址不同时填写）</span><input value={draft.siteUrl} maxLength={1024} placeholder="https://knowledge.example" onChange={event => setDraft({ ...draft, siteUrl: event.currentTarget.value })} /></label>
          <p className="hint">当前版本只在本地预览 Git。保存地址后可在浏览器打开知枝，不会发送资料或令牌。</p>
        </fieldset>
        <div className="actions">
          <button type="submit" disabled={busy}>保存设置</button>
          <button className="quiet-button" type="button" disabled={busy || !settings.input.apiUrl} onClick={() => {
            void run(async () => { await invoke('open_service_page', { page: 'health' }) })
          }}>查看服务状态</button>
          <button className="quiet-button" type="button" disabled={busy || !(settings.input.apiUrl || settings.input.siteUrl)} onClick={() => {
            void run(async () => { await invoke('open_service_page', { page: 'sources' }) })
          }}>打开知枝来源页</button>
        </div>
      </form>
      <section className="stack settings-sheet" aria-labelledby="git-installation">
        <h2 id="git-installation">本机 Git 程序</h2>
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
      {notice ? <p className="hint path" role="status">{notice}</p> : null}
      {error ? <p className="error path" role="alert">{error}</p> : null}
    </section>
  )
}
