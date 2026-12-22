import { invoke } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'
import { GIT_SUMMARY_MAX_BODY_BYTES, GitSummaryIngestPayloadSchema, type GitSummaryIngestPayload, type GitSummaryIngestResultSchema } from '@zhizhi/contracts'
import { useEffect, useRef, useState, type ReactElement } from 'react'
import { errorMessage } from './capture.ts'
import type { Settings } from './SettingsPanel.tsx'

interface Commit {
  readonly id: string
  readonly subject: string
}

interface RepoChoice {
  readonly id: number
  readonly path: string
}

interface FrozenPreview {
  readonly id: number
  readonly raw: string
  readonly target: string
}

interface Preview extends FrozenPreview {
  readonly data: GitSummaryIngestPayload
  readonly sizeBytes: number
  readonly generation: number
}

type Delivery =
  | { readonly status: 'saved'; readonly sourceId: ReturnType<typeof GitSummaryIngestResultSchema.parse>['sourceId'] }
  | { readonly status: 'rejected' | 'paused' | 'unknown' | 'not_sent'; readonly message: string }

type RepoDelivery = Delivery & { readonly repoId: number }

interface SentSnapshot {
  readonly raw: string
  readonly sizeBytes: number
  readonly repoLabel: string
  readonly commitRange: string
  readonly commitCount: number
  readonly target: string
}

interface Repo extends RepoChoice {
  readonly selected: boolean
  readonly from: string
  readonly to: string
  readonly label: string
  readonly commits: readonly Commit[]
  readonly preview: Preview | null
  readonly delivery: Delivery | null
  readonly lastSent: SentSnapshot | null
}

interface BatchReview {
  readonly id: number | null
  readonly target: string
  readonly rows: readonly {
    readonly repoId: number
    readonly repoLabel: string
    readonly commitRange: string
    readonly sizeBytes: number
    readonly commitCount: number
    readonly diffLines: number
    readonly changedFiles: number
    readonly raw: string
  }[]
  readonly rejected: readonly { readonly repoId: number; readonly message: string }[]
}

type Confirmation =
  | { readonly kind: 'preview'; readonly generation: number; readonly target: string; readonly repoId: number; readonly preview: Preview }
  | { readonly kind: 'batch'; readonly generation: number; readonly target: string; readonly batch: BatchReview }

const activity = {
  choose: '等待选择仓库…',
  remove: '正在移除仓库…',
  list: '正在读取本机提交…',
  preview: '正在检查和过滤提交内容…',
  prepare: '正在采集所选仓库，尚未发送…',
  previewSend: '正在等待知枝生成草稿…',
  batchSend: '正在逐个生成知枝草稿…',
} as const

type Activity = keyof typeof activity

function inputFor(repo: Repo) {
  return { repoId: repo.id, from: repo.from, to: repo.to, label: repo.label || null }
}

function completeRange(repo: Repo): boolean {
  return Boolean(repo.from.trim() && repo.to.trim())
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} 字节`
  return `${(bytes / 1024).toFixed(1)} KiB（${bytes.toLocaleString('zh-CN')} 字节）`
}

function freshRepo(choice: RepoChoice): Repo {
  return {
    ...choice,
    selected: true,
    from: 'HEAD~1',
    to: 'HEAD',
    label: '',
    commits: [],
    preview: null,
    delivery: null,
    lastSent: null,
  }
}

export function GitPanel({ settings, onSettings }: { readonly settings: Settings | null; readonly onSettings: () => void }): ReactElement {
  const [repos, setRepos] = useState<Repo[]>([])
  const [pending, setPending] = useState<Activity | null>(null)
  const [confirmation, setConfirmation] = useState<Confirmation | null>(null)
  const [error, setError] = useState('')
  const working = useRef(false)
  const submitFocus = useRef<HTMLHeadingElement>(null)
  const target = settings?.input.apiUrl ?? ''
  const generation = settings?.gitGeneration ?? 0
  const review = confirmation?.generation === generation && confirmation.target === target ? confirmation : null
  const selected = repos.filter(repo => repo.selected)
  const locked = pending !== null || review !== null
  const canSend = target !== '' && settings?.tokenConfigured === true

  useEffect(() => {
    let active = true
    let unlisten: (() => void) | undefined
    void listen<RepoDelivery>('git-delivery', ({ payload }) => {
      if (active) setRepos(previous => previous.map(repo => repo.id === payload.repoId ? { ...repo, delivery: payload } : repo))
    }, { target: 'main' }).then((stop) => {
      if (active) unlisten = stop
      else stop()
    }).catch(() => {
      if (active) setError('无法显示上传进度，操作结束后仍会显示仓库结果。')
    })
    return () => { active = false; unlisten?.() }
  }, [])

  useEffect(() => { if (review) submitFocus.current?.focus() }, [review])

  useEffect(() => {
    setRepos(previous => previous.some(repo => repo.preview || repo.delivery || repo.lastSent)
      ? previous.map(repo => ({ ...repo, preview: null, delivery: null, lastSent: null }))
      : previous)
  }, [generation, target])

  async function run(kind: Activity, action: () => Promise<void>): Promise<void> {
    if (working.current) return
    working.current = true
    setPending(kind)
    setError('')
    try {
      await action()
    } catch (cause) {
      const detail = errorMessage(cause)
      setError(kind === 'previewSend' || kind === 'batchSend'
        ? `上传未完成：${detail}。如无法确认是否已发出，请先到知枝来源页核对，不要直接重发。`
        : detail)
    } finally {
      working.current = false
      setPending(null)
    }
  }

  function update(id: number, patch: Partial<Repo>): void {
    setRepos(previous => previous.map(repo => repo.id === id ? { ...repo, ...patch } : repo))
  }

  function updateScope(id: number, patch: Partial<Pick<Repo, 'from' | 'to' | 'label'>>): void {
    update(id, { ...patch, preview: null, delivery: null, lastSent: null })
  }

  async function choose(): Promise<void> {
    const added = await invoke<RepoChoice[]>('choose_repositories')
    setRepos(previous => [...previous, ...added.map(freshRepo)])
  }

  async function preview(repo: Repo): Promise<void> {
    update(repo.id, { preview: null, delivery: null, lastSent: null })
    const result = await invoke<FrozenPreview>('preview_git', { input: inputFor(repo) })
    const sizeBytes = new TextEncoder().encode(result.raw).byteLength
    if (sizeBytes > GIT_SUMMARY_MAX_BODY_BYTES) throw new Error('本地预览超过 256 KiB，无法上传。')
    const value: unknown = JSON.parse(result.raw)
    const checked = GitSummaryIngestPayloadSchema.safeParse(value)
    if (!checked.success) throw new Error('本地预览格式不符合契约，无法上传。')
    update(repo.id, { preview: { ...result, data: checked.data, sizeBytes, generation } })
  }

  async function prepare(): Promise<void> {
    setConfirmation(null)
    const batch = await invoke<BatchReview>('prepare_git_batch', { inputs: selected.map(inputFor) })
    setRepos(previous => previous.map((repo) => {
      const rejected = batch.rejected.find(item => item.repoId === repo.id)
      if (rejected) {
        return { ...repo, preview: null, delivery: { status: 'rejected', message: rejected.message }, lastSent: null }
      }
      return batch.rows.some(row => row.repoId === repo.id)
        ? { ...repo, delivery: null, lastSent: null }
        : repo
    }))
    if (batch.id !== null) setConfirmation({ kind: 'batch', batch, generation, target: batch.target })
    else setError('没有可发送的仓库。请核对各仓库的采集结果。')
  }

  async function send(confirmed: Confirmation): Promise<void> {
    setConfirmation(null)
    if (confirmed.kind === 'preview') {
      const { repoId, preview } = confirmed
      update(repoId, {
        preview: null,
        delivery: null,
        lastSent: {
          raw: preview.raw,
          sizeBytes: preview.sizeBytes,
          repoLabel: preview.data.repoLabel,
          commitRange: preview.data.commitRange,
          commitCount: preview.data.commitMessages.length,
          target: confirmed.target,
        },
      })
      const delivery = await invoke<Delivery>('upload_git_preview', { repoId, previewId: preview.id, target: confirmed.target })
      update(repoId, { delivery })
      return
    }
    const { batch } = confirmed
    const rowsById = new Map(batch.rows.map(row => [row.repoId, row]))
    setRepos(previous => previous.map((repo) => {
      const row = rowsById.get(repo.id)
      if (!row) return repo
      return {
        ...repo,
        preview: null,
        delivery: null,
        lastSent: {
          raw: row.raw,
          sizeBytes: row.sizeBytes,
          repoLabel: row.repoLabel,
          commitRange: row.commitRange,
          commitCount: row.commitCount,
          target: confirmed.target,
        },
      }
    }))
    const reports = await invoke<RepoDelivery[]>('upload_git_batch', { id: batch.id, target: confirmed.target })
    setRepos(previous => previous.map((repo) => {
      const delivery = reports.find(report => report.repoId === repo.id)
      return delivery ? { ...repo, delivery } : repo
    }))
  }

  function cancelGit(): void {
    void invoke('cancel_git').catch((cause: unknown) => setError(errorMessage(cause)))
  }

  return (
    <section className="page" aria-labelledby="git-title">
      <header className="page-head">
        <div><h1 id="git-title">Git 采集</h1><p>按仓库采集已提交的净差异。本地预览不联网。</p></div>
        <button className="quiet-button" type="button" onClick={onSettings}>Git 设置</button>
      </header>
      <section className="stack settings-sheet" aria-label="仓库和上传">
        <div className="actions">
          <button className="quiet-button" type="button" disabled={locked} onClick={() => { void run('choose', choose) }}>选择仓库（可多选）</button>
          {settings?.input.autoUpload ? (
            <button type="button" disabled={locked || !canSend || selected.length === 0} onClick={() => { void run('prepare', prepare) }}>
              采集并上传（{selected.length}）
            </button>
          ) : null}
          <button className="quiet-button" type="button" disabled={!(target || settings?.input.siteUrl)} onClick={() => {
            void invoke('open_service_page', { page: 'sources' }).catch((cause: unknown) => setError(errorMessage(cause)))
          }}>打开知枝来源页</button>
        </div>
        <p className="hint path">{target ? `上传 API：${target}` : '在设置中保存知枝 API 地址后才能上传。'}</p>
        {target && !canSend ? <p className="hint">请在设置中添加此地址的 Git 采集令牌。无需令牌也可本地预览。</p> : null}
        <p className="hint">{repos.length ? '各仓库独立设置范围。上传只生成草稿，正式存卡仍在知枝网页确认。' : '可多选本机仓库根目录、工作树根目录或裸仓库。'}</p>
      </section>
      {pending ? <div className="actions">
        <p role="status" className="hint">{activity[pending]}</p>
        {pending === 'prepare' || pending === 'preview' || pending === 'list' || pending === 'batchSend' ? (
          <button className="quiet-button" type="button" onClick={cancelGit}>{pending === 'batchSend' ? '停止发送剩余仓库' : '取消 Git 读取'}</button>
        ) : null}
      </div> : null}
      {error ? <p className="error" role="alert">{error}</p> : null}
      {review ? (
        <section className="stack preview-sheet" aria-labelledby="upload-review-title">
          <h2 ref={submitFocus} tabIndex={-1} id="upload-review-title">{review.kind === 'batch' ? '确认批量上传' : '确认上传预览'}</h2>
          <p className="path">目标：<code>{review.target}</code></p>
          <p className="hint">过滤后的差异、提交说明和项目名片将发给知枝及其解析模型，内容仍可能含敏感信息。</p>
          {review.kind === 'batch' ? <>
            <ul className="stack">
              {review.batch.rows.map(row => <li key={row.repoId} className="path">
                <strong>{row.repoLabel}</strong>
                <p className="hint">{repos.find(repo => repo.id === row.repoId)?.path}</p>
                <code>{row.commitRange}</code>
                <p className="hint">
                  {row.commitCount} 条提交 · {row.changedFiles} 个文件 · {row.diffLines} 行差异 · {formatBytes(row.sizeBytes)}
                </p>
                <details>
                  <summary>查看过滤后预览</summary>
                  <pre tabIndex={0} aria-label={`${row.repoLabel} 的过滤后 JSON 预览`}>{row.raw}</pre>
                </details>
              </li>)}
            </ul>
            {review.batch.rejected.length ? <p className="error">另有 {review.batch.rejected.length} 个仓库采集失败，不会发送。详情见各仓库。</p> : null}
          </> : <>
            <p className="path"><strong>{review.preview.data.repoLabel}</strong> <code>{review.preview.data.commitRange}</code></p>
            <p className="hint">
              {review.preview.data.commitMessages.length} 条提交 · {formatBytes(review.preview.sizeBytes)}
            </p>
          </>}
          <div className="actions">
            <button type="button" disabled={pending !== null} onClick={() => { void run(review.kind === 'batch' ? 'batchSend' : 'previewSend', () => send(review)) }}>
              {review.kind === 'batch' ? `确认发送 ${review.batch.rows.length} 个仓库` : '确认发送这份预览'}
            </button>
            <button className="quiet-button" type="button" disabled={pending !== null} onClick={() => {
              setConfirmation(null)
              if (review.kind === 'batch') cancelGit()
            }}>取消，不发送</button>
          </div>
        </section>
      ) : null}
      {repos.map((repo) => {
        const current = repo.preview?.generation === generation && repo.preview.target === target ? repo.preview : null
        return (
          <section key={repo.id} className="stack settings-sheet" aria-label={`Git 仓库 ${repo.path}`}>
            <div className="panel-head git-row-head">
              <label className="check path"><input type="checkbox" checked={repo.selected} disabled={locked} onChange={event => update(repo.id, { selected: event.currentTarget.checked })} />{repo.path}</label>
              <button className="quiet-button" type="button" disabled={locked} onClick={() => { void run('remove', async () => {
                await invoke('remove_repository', { repoId: repo.id })
                setRepos(previous => previous.filter(item => item.id !== repo.id))
              }) }}>移除</button>
            </div>
            <div className="commit-fields">
              <label>起始提交<input list={`commits-${repo.id}`} maxLength={1024} value={repo.from} disabled={locked} onChange={event => updateScope(repo.id, { from: event.currentTarget.value })} /></label>
              <label>结束提交<input list={`commits-${repo.id}`} maxLength={1024} value={repo.to} disabled={locked} onChange={event => updateScope(repo.id, { to: event.currentTarget.value })} /></label>
              <datalist id={`commits-${repo.id}`}>{repo.commits.map(commit => <option key={commit.id} value={commit.id}>{commit.subject || '无提交说明'}</option>)}</datalist>
            </div>
            <label>项目别名<input maxLength={120} placeholder={settings?.input.defaultAlias || '未填写时使用仓库目录名'} value={repo.label} disabled={locked} onChange={event => updateScope(repo.id, { label: event.currentTarget.value })} /></label>
            <div className="actions">
              <button className="quiet-button" type="button" disabled={locked} onClick={() => { void run('list', async () => {
                update(repo.id, { commits: await invoke<Commit[]>('list_commits', { repoId: repo.id }) })
              }) }}>读取最近提交</button>
              <button className="quiet-button" type="button" disabled={locked || !completeRange(repo)} onClick={() => { void run('preview', () => preview(repo)) }}>生成本地预览</button>
            </div>
            {repo.delivery ? <p className={repo.delivery.status === 'saved' ? 'hint path' : 'error'} role="status">
              {repo.delivery.status === 'saved' ? `已生成知枝草稿：${repo.delivery.sourceId}` : repo.delivery.message}
            </p> : null}
            {repo.lastSent && repo.delivery?.status !== 'saved' && repo.delivery?.status !== 'not_sent' ? (
              <details className="preview-sheet">
                <summary>查看本次发送的过滤后预览（{repo.lastSent.commitCount} 条提交 · {formatBytes(repo.lastSent.sizeBytes)}）</summary>
                <p className="path">目标：<code>{repo.lastSent.target}</code></p>
                <p className="path"><strong>{repo.lastSent.repoLabel}</strong> <code>{repo.lastSent.commitRange}</code></p>
                <pre tabIndex={0} aria-label="本次发送的过滤后 JSON 预览">{repo.lastSent.raw}</pre>
              </details>
            ) : null}
            {current ? (
              <div className="stack preview-sheet" aria-label="本地 Git 预览">
                <header className="panel-head git-row-head"><h2>{current.data.repoLabel}</h2><span className="hint">{current.data.commitMessages.length} 条提交 · {formatBytes(current.sizeBytes)}</span></header>
                <p className="path"><code>{current.data.commitRange}</code></p>
                <pre tabIndex={0} aria-label="过滤后的 JSON 预览">{current.raw}</pre>
                <div className="actions">
                  <button type="button" disabled={locked || !canSend} onClick={() => {
                    setConfirmation({ kind: 'preview', generation, target, repoId: repo.id, preview: current })
                  }}>上传这份预览</button>
                </div>
              </div>
            ) : null}
          </section>
        )
      })}
    </section>
  )
}
