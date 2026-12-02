import { invoke } from '@tauri-apps/api/core'
import { GIT_SUMMARY_MAX_BODY_BYTES, GitSummaryIngestPayloadSchema, type GitSummaryIngestPayload } from '@zhizhi/contracts'
import { useState, type ReactElement } from 'react'
import { errorMessage } from './capture.ts'
import type { Settings } from './SettingsPanel.tsx'

interface Commit {
  readonly id: string
  readonly subject: string
}

interface GitPreview {
  readonly raw: string
  readonly data: GitSummaryIngestPayload
  readonly sizeBytes: number
  readonly defaultAlias: string
  readonly gitPath: string | null
}

export function GitPanel({ settings, onSettings }: { readonly settings: Settings | null; readonly onSettings: () => void }): ReactElement {
  const [repo, setRepo] = useState('')
  const [commits, setCommits] = useState<Commit[]>([])
  const [from, setFrom] = useState('HEAD~1')
  const [to, setTo] = useState('HEAD')
  const [label, setLabel] = useState('')
  const [preview, setPreview] = useState<GitPreview | null>(null)
  const [pending, setPending] = useState<'choose' | 'list' | 'preview' | null>(null)
  const [error, setError] = useState('')
  const defaultAlias = settings?.input.defaultAlias ?? ''
  const gitPath = settings?.gitPath ?? null
  const visiblePreview = preview && preview.defaultAlias === defaultAlias && preview.gitPath === gitPath ? preview : null

  async function run(kind: NonNullable<typeof pending>, action: () => Promise<void>): Promise<void> {
    if (pending !== null) return
    setPending(kind)
    setError('')
    try {
      await action()
    } catch (cause) {
      setError(errorMessage(cause))
    } finally {
      setPending(null)
    }
  }

  async function generate(): Promise<void> {
    setPreview(null)
    const raw = await invoke<string>('preview_git', { input: { from, to, label: label || null } })
    const sizeBytes = new TextEncoder().encode(raw).byteLength
    if (sizeBytes > GIT_SUMMARY_MAX_BODY_BYTES) throw new Error('Invalid local preview size')
    const value: unknown = JSON.parse(raw)
    const result = GitSummaryIngestPayloadSchema.safeParse(value)
    if (!result.success) throw new Error('Invalid local preview')
    setPreview({ raw, data: result.data, sizeBytes, defaultAlias, gitPath })
  }

  return (
    <section className="page" aria-labelledby="git-title">
      <header className="page-head">
        <div><h1 id="git-title">Git 采集</h1><p>对比两次提交，预览过滤后的净差异。不会读取未提交内容或联网。</p></div>
        <button className="quiet-button" type="button" onClick={onSettings}>检查 Git 设置</button>
      </header>
      <form className="stack settings-sheet" onSubmit={(event) => {
        event.preventDefault()
        void run('preview', generate)
      }}>
        <div className="actions">
          <button className="quiet-button" type="button" disabled={pending !== null} onClick={() => {
            void run('choose', async () => {
              const path = await invoke<string | null>('choose_repository')
              if (!path) return
              setRepo(path)
              setCommits([])
              setPreview(null)
              setFrom('HEAD~1')
              setTo('HEAD')
              setLabel('')
              setPending('list')
              setCommits(await invoke<Commit[]>('list_commits'))
            })
          }}>选择仓库</button>
          {repo ? <button className="quiet-button" type="button" disabled={pending !== null} onClick={() => {
            void run('list', async () => {
              setPreview(null)
              setCommits(await invoke<Commit[]>('list_commits'))
            })
          }}>刷新提交列表</button> : null}
        </div>
        <p className="hint path">{repo || '选择仓库根目录、工作树根目录或裸仓库。'}</p>
        <div className="commit-fields">
          <label>起始提交<input list="recent-commits" maxLength={1024} value={from} required disabled={!repo || pending !== null} onChange={(event) => { setFrom(event.currentTarget.value); setPreview(null) }} /></label>
          <label>结束提交<input list="recent-commits" maxLength={1024} value={to} required disabled={!repo || pending !== null} onChange={(event) => { setTo(event.currentTarget.value); setPreview(null) }} /></label>
          <datalist id="recent-commits">{commits.map(commit => <option key={commit.id} value={commit.id}>{commit.subject || '无提交说明'}</option>)}</datalist>
        </div>
        <label>项目别名<input maxLength={120} placeholder={defaultAlias || '未填写时使用仓库目录名'} value={label} disabled={!repo || pending !== null} onChange={(event) => { setLabel(event.currentTarget.value); setPreview(null) }} /></label>
        <p className="hint">可选择最近提交，也可输入 SHA 或 Git 引用。起点必须是终点的祖先。</p>
        <div className="actions">
          <button type="submit" disabled={!repo || pending !== null}>生成本地预览</button>
          {pending === 'list' || pending === 'preview' ? <button className="quiet-button" type="button" onClick={() => {
            void invoke('cancel_git').catch((cause: unknown) => setError(errorMessage(cause)))
          }}>取消 Git 读取</button> : null}
        </div>
        {pending ? <p role="status" className="hint">{pending === 'choose' ? '等待选择仓库…' : pending === 'list' ? '正在读取本机提交…' : '正在检查和过滤提交内容…'}</p> : null}
        {error ? <p className="error" role="alert">{error}</p> : null}
      </form>
      {visiblePreview ? (
        <section className="stack preview-sheet" aria-label="本地 Git 预览">
          <header className="panel-head"><h2>{visiblePreview.data.repoLabel}</h2><span className="hint">{visiblePreview.data.commitMessages.length} 条提交 · {visiblePreview.sizeBytes.toLocaleString('zh-CN')} 字节</span></header>
          <p className="path"><code>{visiblePreview.data.commitRange}</code></p>
          <p className="hint">下方是完整的本地预览。过滤不能排除所有写在代码或提交说明里的敏感信息。</p>
          <pre tabIndex={0} aria-label="过滤后的 JSON 预览">{visiblePreview.raw}</pre>
        </section>
      ) : null}
    </section>
  )
}
