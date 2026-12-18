import { invoke } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'
import { useCallback, useEffect, useRef, useState, type ReactElement } from 'react'
import { errorMessage, hasMoreText, isText, readInboxText, saveTextEdit, type InboxItem } from './capture.ts'
import { DropTarget } from './DropTarget.tsx'
import {
  uploadStatusLabel,
  mergeUploadRecord,
  listenUploadStatus,
  type UploadRecord,
} from './upload.ts'

const date = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'short', timeStyle: 'short' })
const pageSize = 100

function itemSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  return bytes < 1024 ** 2 ? `${(bytes / 1024).toFixed(1)} KiB` : `${(bytes / 1024 ** 2).toFixed(1)} MiB`
}

export function Inbox({ onSettings }: { readonly onSettings: () => void }): ReactElement {
  const [items, setItems] = useState<InboxItem[]>([])
  const [uploads, setUploads] = useState<UploadRecord[]>([])
  const [entry, setEntry] = useState<(InboxItem & { readonly text: string; readonly complete: boolean }) | null>(null)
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

  useEffect(() => {
    if (!notice) return
    const timer = window.setTimeout(() => setNotice(''), 4000)
    return () => window.clearTimeout(timer)
  }, [notice])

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

  useEffect(() => {
    let active = true
    let unlisten: (() => void) | undefined
    const refresh = (): void => {
      void invoke<UploadRecord[]>('list_uploads').then((list) => {
        if (active) setUploads(list)
      }).catch((cause: unknown) => {
        if (active) setNotice(errorMessage(cause))
      })
    }
    void listenUploadStatus((record) => {
      if (active) setUploads(previous => mergeUploadRecord(previous, record))
    }, 'main').then((stop) => {
      if (active) unlisten = stop
      else stop()
    }).catch(() => {
      if (active) setNotice('自动刷新上传状态不可用，可在重试或刷新后查看。')
    })
    refresh()
    return () => { active = false; unlisten?.() }
  }, [])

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

  async function showEntry(item: InboxItem): Promise<void> {
    const text = isText(item) ? await readInboxText(item) : ''
    setEntry({ ...item, text, complete: !hasMoreText(item) })
  }

  async function copy(current: NonNullable<typeof entry>): Promise<void> {
    const text = current.complete ? current.text : await readInboxText(current, true)
    try {
      await navigator.clipboard.writeText(text)
      setNotice('已复制正文。')
    } catch (_cause) {
      if (!current.complete) {
        setNotice('无法写入剪贴板。请点「编辑全文」后手动复制。')
        return
      }
      body.current?.focus()
      body.current?.select()
      setNotice('已选中正文，请按 Ctrl+C 或 ⌘C 复制。')
    }
  }

  const uploadByItem = new Map(uploads.map(upload => [upload.itemId, upload]))
  const activeUpload = entry ? uploadByItem.get(entry.id) : undefined

  function openSources(): void {
    void invoke('open_service_page', { page: 'sources' }).catch((cause: unknown) => setNotice(errorMessage(cause)))
  }

  function queueUpload(itemId: number, retry: boolean): void {
    void act(async () => {
      const record = await invoke<UploadRecord>(retry ? 'retry_upload' : 'upload_item', { itemId })
      setUploads(previous => mergeUploadRecord(previous, record))
      setNotice(record.status === 'saved' ? '这份资料已生成知枝草稿。' : '已加入上传队列。')
    })
  }

  return (
    <section className="page" aria-labelledby="inbox-title">
      <header className="page-head">
        <div><h1 id="inbox-title">收件箱</h1><p>文字、文本文件和图片先保存在这台电脑；开启「拖入后自动上传」后也会同步到知枝并生成来源草稿。</p></div>
        <button className="quiet-button" type="button" onClick={onSettings}>设置悬浮卡片</button>
      </header>
      <DropTarget />
      {uploads.length > 0 ? (
        <section className="settings-sheet upload-sheet" aria-labelledby="upload-queue-title">
          <header className="panel-head">
            <h2 id="upload-queue-title">上传队列</h2>
            <button className="quiet-button" type="button" onClick={openSources}>打开知枝来源页</button>
          </header>
          <ul>
            {uploads.map(upload => (
              <li key={upload.itemId} className="upload-row">
                <div>
                  <strong>{upload.title}</strong>
                  <span>{uploadStatusLabel(upload.status)} · {itemSize(upload.sizeBytes)}</span>
                  {upload.message ? (
                    <p className={upload.status === 'failed' || upload.status === 'unknown' ? 'error' : 'hint'}>{upload.message}</p>
                  ) : null}
                  {upload.sourceId ? <p className="hint path">草稿：<code>{upload.sourceId}</code></p> : null}
                </div>
                {upload.status === 'failed' || upload.status === 'unknown' ? (
                  <button className="quiet-button" type="button" disabled={busy} onClick={() => queueUpload(upload.itemId, true)}>重试上传</button>
                ) : null}
              </li>
            ))}
          </ul>
        </section>
      ) : null}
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
                  onClick={() => { void act(async () => { await showEntry(await invoke<InboxItem>('get_entry', { id: item.id })) }) }}
                >
                  <strong>{item.title}</strong>
                  <span>
                    {item.kind === 'text' ? '纯文本' : `.${item.kind}`} · {itemSize(item.sizeBytes)} · {date.format(item.createdAt)}
                    {uploadByItem.get(item.id) ? ` · ${uploadStatusLabel(uploadByItem.get(item.id)?.status ?? 'queued')}` : ''}
                  </span>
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
                  const saved = await saveTextEdit(entry.id, draft.title, draft.text)
                  setDraft(null)
                  setEntry(null)
                  setNotice('修改已保存到本机。')
                  await showEntry(saved)
                })
              }}>
                <label>标题
                  <input value={draft.title} maxLength={256} required disabled={busy}
                    onChange={event => setDraft({ ...draft, title: event.currentTarget.value })} />
                </label>
                <label>正文
                  <textarea value={draft.text} rows={12} required disabled={busy}
                    onChange={event => setDraft({ ...draft, text: event.currentTarget.value })} />
                </label>
                <div className="actions"><button type="submit" disabled={busy}>保存修改</button><button className="quiet-button" type="button" disabled={busy} onClick={() => setDraft(null)}>取消编辑</button></div>
              </form>
            ) : (
              <>
                <h2>{entry.title}</h2>
                <p className="hint">{entry.kind === 'text' ? '纯文本' : `.${entry.kind}`} · {itemSize(entry.sizeBytes)}</p>
                {isText(entry) ? (
                  <>
                    <textarea ref={body} className="note-body" aria-label={entry.complete ? '正文' : '正文开头预览'} readOnly rows={12} value={entry.text} />
                    {!entry.complete ? <p className="hint">这里只显示正文开头。点「编辑全文」或「导出文件」查看完整内容。</p> : null}
                  </>
                ) : <p className="hint">图片保留原始字节，不在这里解码。导出后可用本机图片工具打开。</p>}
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
                    {isText(entry) ? <>
                      <button className="quiet-button" type="button" disabled={busy} onClick={() => { void act(() => copy(entry)) }}>复制正文</button>
                      <button className="quiet-button" type="button" disabled={busy} onClick={() => {
                        void act(async () => {
                          const text = entry.complete ? entry.text : await readInboxText(entry, true)
                          setDraft({ title: entry.title, text })
                        })
                      }}>{entry.complete ? '编辑' : '编辑全文'}</button>
                    </> : null}
                    <button className="quiet-button" type="button" disabled={busy} onClick={() => {
                      void act(async () => {
                        if (await invoke<boolean>('export_entry', { id: entry.id })) setNotice('已导出到所选位置。')
                      })
                    }}>导出文件</button>
                    {activeUpload?.status === 'saved' ? (
                      <button className="quiet-button" type="button" disabled={busy} onClick={openSources}>打开知枝草稿</button>
                    ) : (
                      <button className="quiet-button" type="button" disabled={busy || activeUpload?.status === 'queued' || activeUpload?.status === 'uploading'} onClick={() => {
                        queueUpload(entry.id, activeUpload?.status === 'failed' || activeUpload?.status === 'unknown')
                      }}>
                        {activeUpload?.status === 'failed' || activeUpload?.status === 'unknown'
                          ? '重试上传'
                          : activeUpload?.status === 'queued' || activeUpload?.status === 'uploading'
                            ? '正在上传…'
                            : '上传到知枝'}
                      </button>
                    )}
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
