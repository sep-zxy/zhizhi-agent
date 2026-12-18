import { useCallback, useEffect, useId, useRef, useState, type ReactElement } from 'react'
import { ZhizhiApiError, type ZhizhiApiClient } from '@zhizhi/client-core'
import type { GitCollectorPatSummary } from '@zhizhi/contracts'

type PatId = GitCollectorPatSummary['id']

interface GitCollectorPanelProps {
  readonly api: ZhizhiApiClient
  readonly accessToken: string
  readonly onSessionExpired: (token: string) => void
}

type PatOperation = 'list' | 'create' | 'revoke'
type PatScope = GitCollectorPatSummary['scope']

const SCOPE_OPTIONS: ReadonlyArray<{ readonly value: PatScope; readonly label: string }> = [
  { value: 'git:ingest', label: 'Git 采集（git:ingest）' },
  { value: 'text:ingest', label: '拖拽上传（text:ingest）' },
]

function scopeLabel(scope: PatScope): string {
  return SCOPE_OPTIONS.find(option => option.value === scope)?.label ?? scope
}

const PAT_ERRORS: Record<PatOperation, string> = {
  list: '无法读取采集令牌列表，请重试。',
  create: '未能取得新令牌。请核对名称与有效期，并刷新列表确认创建结果。',
  revoke: '无法确认令牌状态。请刷新列表查看撤销结果。',
}

const SECONDARY_BUTTON = 'rounded-lg border border-[#b4c2b2] bg-white px-3 py-1.5 text-xs font-bold text-[#1f5e47] '
  + 'hover:bg-[#e4f0ea] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#1f5e47] disabled:opacity-60'
const FIELD = 'min-w-0 w-full rounded-lg border border-[#b4c2b2] bg-white px-3 py-2 text-sm font-normal '
  + 'focus-visible:outline-2 focus-visible:outline-[#1f5e47] disabled:opacity-60'

export function GitCollectorPanel({ api, accessToken, onSessionExpired }: GitCollectorPanelProps): ReactElement {
  const [expanded, setExpanded] = useState(false)
  const managerId = useId()

  return (
    <section className="min-w-0 rounded-xl border border-[#d4dcd0] bg-[#fffdf9] p-4" aria-labelledby={`${managerId}-heading`}>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 id={`${managerId}-heading`} className="text-sm font-extrabold text-[#14362a]">桌面采集</h2>
          <p className="mt-1 text-xs leading-relaxed text-[#495b53]">
            网页用于管理 Git 采集与桌面拖拽上传令牌，并审阅草稿。已有来源可通过「刷新数据」查看。
          </p>
        </div>
        <button
          type="button"
          className={SECONDARY_BUTTON}
          aria-expanded={expanded}
          aria-controls={managerId}
          onClick={() => setExpanded(!expanded)}
        >
          {expanded ? '收起令牌管理' : '管理采集令牌'}
        </button>
      </div>
      <div id={managerId} hidden={!expanded}>
        {expanded ? <PatManager api={api} accessToken={accessToken} onSessionExpired={onSessionExpired} /> : null}
      </div>
    </section>
  )
}

function PatManager({ api, accessToken, onSessionExpired }: GitCollectorPanelProps): ReactElement {
  const [pats, setPats] = useState<GitCollectorPatSummary[]>([])
  const [name, setName] = useState('')
  const [scope, setScope] = useState<PatScope>('git:ingest')
  const [expiresInDays, setExpiresInDays] = useState('30')
  const [secret, setSecret] = useState<{ readonly id: PatId; readonly token: string } | null>(null)
  const [revokeTarget, setRevokeTarget] = useState<PatId | null>(null)
  const [pending, setPending] = useState<PatOperation | null>('list')
  const [notice, setNotice] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const active = useRef<AbortController | null>(null)

  const run = useCallback(async (operation: PatOperation, request: (signal: AbortSignal) => Promise<void>): Promise<void> => {
    if (active.current) return
    const controller = new AbortController()
    active.current = controller
    setPending(operation)
    setNotice(null)
    setError(null)
    try {
      await request(controller.signal)
    } catch (err) {
      if (controller.signal.aborted) return
      if (err instanceof ZhizhiApiError && err.status === 401) onSessionExpired(accessToken)
      else setError(PAT_ERRORS[operation])
    } finally {
      if (active.current === controller) {
        active.current = null
        setPending(null)
      }
    }
  }, [accessToken, onSessionExpired])

  const loadPats = useCallback(async (signal: AbortSignal): Promise<void> => {
    const list = await api.listGitCollectorPats(accessToken, signal)
    if (!signal.aborted) setPats(list)
  }, [accessToken, api])

  useEffect(() => {
    void run('list', loadPats)
    return () => {
      // Leaving the manager discards its in-memory secret and ignores late responses.
      active.current?.abort()
      active.current = null
    }
  }, [loadPats, run])

  async function createPat(signal: AbortSignal): Promise<void> {
    setSecret(null)
    setRevokeTarget(null)
    const { pat, token } = await api.createGitCollectorPat(accessToken, { name, scope, expiresInDays: Number(expiresInDays) }, signal)
    if (signal.aborted) return
    setPats(previous => [pat, ...previous.filter(item => item.id !== pat.id)])
    setSecret({ id: pat.id, token })
    setName('')
    setNotice('令牌已创建。请立即妥善保存，明文只在本次创建后显示。')
  }

  async function revokePat(pat: GitCollectorPatSummary, signal: AbortSignal): Promise<void> {
    await api.revokeGitCollectorPat(accessToken, pat.id, signal)
    if (signal.aborted) return
    setSecret(previous => previous?.id === pat.id ? null : previous)
    setRevokeTarget(null)
    setNotice(`已撤销「${pat.name}」。`)
    // DELETE has no body; refresh to get the server's revocation timestamp.
    setPats(previous => previous.filter(item => item.id !== pat.id))
    try {
      await loadPats(signal)
    } catch (err) {
      if (err instanceof ZhizhiApiError && err.status === 401) throw err
      if (!signal.aborted) setError(PAT_ERRORS.list)
    }
  }

  return (
    <div className="mt-4 space-y-3 border-t border-dashed border-[#d4dcd0] pt-4">
      <p className="text-xs text-[#495b53]">
        令牌按用途隔离：<code>git:ingest</code> 仅用于 Git 采集，<code>text:ingest</code> 仅用于桌面拖拽上传文字与图片。请勿把令牌写入仓库、日志或聊天内容。
      </p>
      <form
        className="flex flex-wrap items-end gap-2"
        onSubmit={(event) => {
          event.preventDefault()
          void run('create', createPat)
        }}
      >
        <label className="grid min-w-0 flex-1 gap-1 text-xs font-bold text-[#14362a]">
          令牌名称
          <input
            className={FIELD}
            value={name}
            onChange={event => setName(event.target.value)}
            maxLength={60}
            autoComplete="off"
            required
            disabled={pending !== null}
          />
        </label>
        <label className="grid w-48 gap-1 text-xs font-bold text-[#14362a]">
          用途
          <select
            className={FIELD}
            value={scope}
            onChange={event => setScope(event.target.value as PatScope)}
            disabled={pending !== null}
          >
            {SCOPE_OPTIONS.map(option => <option key={option.value} value={option.value}>{option.label}</option>)}
          </select>
        </label>
        <label className="grid w-28 gap-1 text-xs font-bold text-[#14362a]">
          有效期（天）
          <input
            className={FIELD}
            type="number"
            min={1}
            max={90}
            step={1}
            required
            disabled={pending !== null}
            value={expiresInDays}
            onChange={event => setExpiresInDays(event.target.value)}
          />
        </label>
        <button
          type="submit"
          disabled={pending !== null || !name.trim()}
          className="rounded-lg bg-[#1f5e47] px-3.5 py-2 text-sm font-bold text-white hover:bg-[#14362a]
            focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#1f5e47] disabled:opacity-60"
        >
          {pending === 'create' ? '创建中…' : '创建令牌'}
        </button>
      </form>

      {notice ? <p role="status" className="text-xs font-semibold text-[#1f5e47]">{notice}</p> : null}
      {error ? <p role="alert" className="text-xs font-semibold text-[#9f2d2d]">{error}</p> : null}
      {secret ? (
        <div className="space-y-2 rounded-lg border border-[#b8d4c4] bg-[#f4faf6] p-3 text-xs text-[#14362a]">
          <p>复制下方令牌后可隐藏。收起面板、离开页面或切换账号也会清除明文。</p>
          <code className="block select-all break-all rounded bg-white p-2 font-mono">{secret.token}</code>
          <button type="button" className={SECONDARY_BUTTON} onClick={() => setSecret(null)}>隐藏令牌明文</button>
        </div>
      ) : null}

      <div className="flex items-center justify-between gap-2">
        <h3 className="text-xs font-extrabold text-[#14362a]">采集令牌列表</h3>
        <button type="button" className={SECONDARY_BUTTON} disabled={pending !== null} onClick={() => void run('list', loadPats)}>
          刷新令牌列表
        </button>
      </div>
      {pending === 'list' ? <p role="status" className="text-xs text-[#495b53]">读取令牌列表中…</p> : null}
      {pats.length === 0 && pending === null && !error ? <p className="text-xs text-[#495b53]">暂无采集令牌。</p> : null}
      {pats.length > 0 ? (
        <ul className="space-y-2">
          {pats.map((pat) => {
            const revoking = pat.revokedAt === null && revokeTarget === pat.id
            const status = pat.revokedAt ? '已撤销' : Date.parse(pat.expiresAt) <= Date.now() ? '已过期' : '有效'
            return (
              <li key={pat.id} className="rounded-lg border border-[#d4dcd0] bg-[#fafaf6] p-2.5 text-xs text-[#495b53]">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="min-w-0 space-y-1">
                    <p className="break-all font-bold text-[#14362a]">{pat.name} · {status}</p>
                    <p className="text-[#1f5e47]">{scopeLabel(pat.scope)}</p>
                    <p className="flex flex-wrap gap-x-3 gap-y-1">
                      <span>创建 <PatDate value={pat.createdAt} /></span>
                      <span>到期 <PatDate value={pat.expiresAt} /></span>
                      {pat.revokedAt ? <span>撤销 <PatDate value={pat.revokedAt} /></span> : null}
                    </p>
                  </div>
                  {pat.revokedAt === null ? (
                    <button
                      type="button"
                      className={SECONDARY_BUTTON}
                      aria-label={`撤销令牌 ${pat.name}`}
                      aria-expanded={revoking}
                      disabled={pending !== null}
                      onClick={() => setRevokeTarget(revoking ? null : pat.id)}
                    >
                      撤销
                    </button>
                  ) : null}
                </div>
                {revoking ? (
                  <div className="mt-2 flex flex-wrap items-center gap-2 rounded-lg border border-[#e6b8b8] bg-[#fbeaea] p-2">
                    <p className="font-semibold text-[#9f2d2d]">撤销后此令牌立即失效，且无法恢复。</p>
                    <button
                      type="button"
                      className="rounded-lg bg-[#9f2d2d] px-3 py-1.5 font-bold text-white
                        focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#9f2d2d] disabled:opacity-60"
                      disabled={pending !== null}
                      aria-label={`确认撤销令牌 ${pat.name}`}
                      onClick={() => void run('revoke', signal => revokePat(pat, signal))}
                    >
                      {pending === 'revoke' ? '撤销中…' : '确认撤销'}
                    </button>
                    <button
                      type="button"
                      className={SECONDARY_BUTTON}
                      disabled={pending !== null}
                      onClick={() => setRevokeTarget(null)}
                    >
                      取消
                    </button>
                  </div>
                ) : null}
              </li>
            )
          })}
        </ul>
      ) : null}
    </div>
  )
}

function PatDate({ value }: { readonly value: string }): ReactElement {
  return <time dateTime={value}>{new Date(value).toLocaleString('zh-CN')}</time>
}
