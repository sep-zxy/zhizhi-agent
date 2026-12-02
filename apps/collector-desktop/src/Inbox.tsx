import { invoke } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'
import { useCallback, useEffect, useRef, useState, type ReactElement } from 'react'
import { errorMessage, type InboxEntry, type InboxItem } from './capture.ts'
import { DropTarget } from './DropTarget.tsx'

const date = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'short', timeStyle: 'short' })
const pageSize = 100

export function Inbox({ onSettings }: { readonly onSettings: () => void }): ReactElement {
  const [items, setItems] = useState<InboxItem[]>([])
  const [entry, setEntry] = useState<InboxEntry | null>(null)
  const [draft, setDraft] = useState<{ title: string; text: string } | null>(null)
  const [confirmDelete, setConfirmDelete] = useState(false)
  const [more, setMore] = useState(false)
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState(false)
  const [listError, setListError] = useState('')
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const request = useRef(0)
  const working = useRef(false)
  const body = useRef<HTMLTextAreaElement>(null)

  const load = useCallback(async (before: number | null): Promise<void> => {
    const generation = ++request.current
    setLoading(true)
    setListError('')
    try {
      const added = await invoke<InboxItem[]>('list_inbox', { before })
      if (request.current !== generation) return
      setItems(previous => before === null ? added : [...previous, ...added])
      setMore(added.length === pageSize)
    } catch (cause) {
      if (request.current === generation) setListError(errorMessage(cause))
    } finally {
      if (request.current === generation) setLoading(false)
    }
  }, [])

  useEffect(() => {
    let active = true
    let unlisten: (() => void) | undefined
    void listen('inbox-changed', () => { if (active) void load(null) }, { target: 'main' }).then((stop) => {
      if (active) unlisten = stop
      else stop()
    }).catch(() => {
      if (active) setNotice('自动刷新不可用。可点击「刷新」查看新资料。')
    }).finally(() => {
      // Load after subscribing so a drop during startup cannot be missed.
      if (active) void load(null)
    })
    return () => {
      active = false
      unlisten?.()
      request.current += 1
    }
  }, [load])

  async function act(action: () => Promise<void>): Promise<void> {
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

  async function copy(text: string): Promise<void> {
    try {
      await navigator.clipboard.writeText(text)
      setNotice('已复制正文。')
    } catch (_cause) {
      body.current?.focus()
      body.current?.select()
      setNotice('已选中正文，请按 Ctrl+C 或 ⌘C 复制。')
    }
  }

  return (
    <section className="page" aria-labelledby="inbox-title">
      <header className="page-head">
        <div><h1 id="inbox-title">收件箱</h1><p>文字和文本文件保存在这台电脑，不会自动上传。</p></div>
        <button className="quiet-button" type="button" onClick={onSettings}>设置悬浮卡片</button>
      </header>
      <DropTarget />
      <div className="inbox-workspace">
        <section className="inbox-list" aria-labelledby="inbox-recent">
          <header className="panel-head">
            <h2 id="inbox-recent">最近收集</h2>
            <button className="quiet-button" type="button" disabled={loading} onClick={() => { void load(null) }}>刷新</button>
          </header>
          {listError ? <p className="error" role="alert">{listError}</p> : null}
          {items.length === 0 && !listError ? <p className="hint">{loading ? '正在读取收件箱…' : '拖入或粘贴一段文字，在这里回看。'}</p> : null}
          <ul>
            {items.map(item => (
              <li key={item.id}>
                <button
                  className="inbox-row"
                  type="button"
                  disabled={busy || draft !== null || confirmDelete}
                  aria-pressed={entry?.id === item.id}
                  onClick={() => { void act(async () => { setEntry(await invoke<InboxEntry>('get_entry', { id: item.id })) }) }}
                >
                  <strong>{item.title}</strong>
                  <span>{item.kind === 'text' ? '纯文本' : `.${item.kind}`} · {date.format(item.createdAt)}</span>
                </button>
              </li>
            ))}
          </ul>
          {more ? (
            <button className="quiet-button" type="button" disabled={loading} onClick={() => {
              const last = items.at(-1)
              if (last) void load(last.id)
            }}>加载更早的资料</button>
          ) : null}
        </section>
        <section className="entry" aria-label="资料详情" aria-busy={busy}>
          {error ? <p className="error" role="alert">{error}</p> : null}
          <p className="hint" role="status" hidden={!notice}>{notice}</p>
          {entry ? (
            draft ? (
              <form className="stack" onSubmit={(event) => {
                event.preventDefault()
                void act(async () => {
                  const saved = await invoke<InboxEntry>('edit_entry', { id: entry.id, title: draft.title, text: draft.text })
                  setEntry(saved)
                  setDraft(null)
                  setNotice('修改已保存到本机。')
                  await load(null)
                })
              }}>
                <label>标题<input value={draft.title} maxLength={256} required onChange={event => setDraft({ ...draft, title: event.currentTarget.value })} /></label>
                <label>正文<textarea value={draft.text} rows={12} maxLength={262144} required onChange={event => setDraft({ ...draft, text: event.currentTarget.value })} /></label>
                <div className="actions"><button type="submit" disabled={busy}>保存修改</button><button className="quiet-button" type="button" disabled={busy} onClick={() => setDraft(null)}>取消编辑</button></div>
              </form>
            ) : (
              <>
                <h2>{entry.title}</h2>
                <textarea ref={body} className="note-body" aria-label="正文" readOnly rows={12} value={entry.text} />
                {confirmDelete ? (
                  <div className="stack">
                    <p>删除后无法从采集器恢复这条资料。</p>
                    <div className="actions">
                      <button className="danger-button" type="button" disabled={busy} onClick={() => {
                        void act(async () => {
                          await invoke('delete_entry', { id: entry.id })
                          setEntry(null)
                          setConfirmDelete(false)
                          setNotice('已删除本机资料。')
                          await load(null)
                        })
                      }}>确认删除</button>
                      <button className="quiet-button" type="button" disabled={busy} onClick={() => setConfirmDelete(false)}>取消</button>
                    </div>
                  </div>
                ) : (
                  <div className="actions">
                    <button className="quiet-button" type="button" disabled={busy} onClick={() => { void copy(entry.text) }}>复制正文</button>
                    <button className="quiet-button" type="button" disabled={busy} onClick={() => setDraft({ title: entry.title, text: entry.text })}>编辑</button>
                    <button className="quiet-button" type="button" disabled={busy} onClick={() => {
                      void act(async () => {
                        if (await invoke<boolean>('export_entry', { id: entry.id })) setNotice('已导出到所选位置。')
                      })
                    }}>导出文件</button>
                    <button className="quiet-button danger-button" type="button" disabled={busy} onClick={() => setConfirmDelete(true)}>删除</button>
                  </div>
                )}
              </>
            )
          ) : <p className="hint">选择一条资料，查看正文、编辑或导出。</p>}
        </section>
      </div>
    </section>
  )
}
