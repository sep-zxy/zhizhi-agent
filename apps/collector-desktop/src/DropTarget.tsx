import { invoke } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'
import { useEffect, useRef, useState, type ReactElement } from 'react'
import { BrandMark } from './brand.tsx'
import { acceptedFiles, collectDrop, collectFiles, collectText, errorMessage, type CaptureResult } from './capture.ts'
import { listenUploadStatus, uploadEventMessage } from './upload.ts'

type FloatMode = 'compact' | 'expanded' | 'docked'
type DockEdge = 'left' | 'right' | 'top'

interface FloatStatePayload {
  readonly mode: FloatMode
  readonly edge: DockEdge | null
}

export function DropTarget({ floating = false }: { readonly floating?: boolean }): ReactElement {
  const [dragging, setDragging] = useState(false)
  const [busy, setBusy] = useState(false)
  const [status, setStatus] = useState<CaptureResult | null>(null)
  const [uploadNotice, setUploadNotice] = useState<{ readonly message: string; readonly error: boolean } | null>(null)
  const [floatState, setFloatState] = useState<FloatStatePayload>({ mode: 'compact', edge: null })
  const active = useRef(false)
  const fileInput = useRef<HTMLInputElement>(null)

  useEffect(() => {
    if (!status || status.skipped) return
    const timer = window.setTimeout(() => setStatus(null), 4000)
    return () => window.clearTimeout(timer)
  }, [status])

  useEffect(() => {
    if (!uploadNotice) return
    const timer = window.setTimeout(() => setUploadNotice(null), 6000)
    return () => window.clearTimeout(timer)
  }, [uploadNotice])

  useEffect(() => {
    if (!floating) return
    let current = true
    let unlistenUpload: (() => void) | undefined
    let unlistenFloat: (() => void) | undefined

    void invoke<FloatStatePayload>('get_float_state').then((state) => {
      if (current) setFloatState(state)
    }).catch(() => undefined)

    void listen<FloatStatePayload>('float-state', (event) => {
      if (current) setFloatState(event.payload)
    }, { target: 'capture' }).then((stop) => {
      if (current) unlistenFloat = stop
      else stop()
    }).catch(() => undefined)

    void listenUploadStatus((record) => {
      if (!current) return
      setUploadNotice({
        message: uploadEventMessage(record),
        error: record.status === 'failed' || record.status === 'unknown',
      })
    }).then((stop) => {
      if (current) unlistenUpload = stop
      else stop()
    }).catch((_cause: unknown) => {
      if (current) setUploadNotice({ message: '无法显示上传进度，请打开主窗口查看上传队列。', error: true })
    })
    return () => {
      current = false
      unlistenUpload?.()
      unlistenFloat?.()
    }
  }, [floating])

  useEffect(() => {
    if (!floating) return
    const keepOpen = dragging || busy || status !== null || uploadNotice !== null
    void invoke('set_float_active', { active: keepOpen }).catch(() => undefined)
  }, [floating, dragging, busy, status, uploadNotice])

  async function run(action: () => Promise<CaptureResult>): Promise<void> {
    if (active.current) return
    active.current = true
    setBusy(true)
    setStatus(null)
    setUploadNotice(null)
    try {
      setStatus(await action())
    } catch (error) {
      setStatus({ message: errorMessage(error), skipped: 1 })
    } finally {
      active.current = false
      setBusy(false)
    }
  }

  function windowAction(command: 'show_inbox' | 'hide_float'): void {
    void invoke(command).catch((error: unknown) => setStatus({ message: errorMessage(error), skipped: 1 }))
  }

  const dropHandlers = {
    onDragOver: (event: React.DragEvent) => {
      event.preventDefault()
      event.dataTransfer.dropEffect = busy ? 'none' : 'copy'
      setDragging(!busy)
    },
    onDragLeave: (event: React.DragEvent) => {
      if (!(event.relatedTarget instanceof Node) || !event.currentTarget.contains(event.relatedTarget)) setDragging(false)
    },
    onDrop: (event: React.DragEvent) => {
      event.preventDefault()
      setDragging(false)
      const data = event.dataTransfer
      void run(() => collectDrop(data))
    },
    onPaste: (event: React.ClipboardEvent) => {
      const text = event.clipboardData.getData('text/plain')
      event.preventDefault()
      void run(async () => {
        await collectText(text)
        return { message: '已收集粘贴的文字。', skipped: 0 }
      })
    },
  }

  if (floating && floatState.mode === 'docked') {
    return (
      <section
        className="float-dock-tab"
        data-edge={floatState.edge ?? 'right'}
        aria-label="知枝采集（贴边隐藏，鼠标靠近展开）"
        {...dropHandlers}
      >
        <span className="float-dock-bar" aria-hidden="true" />
      </section>
    )
  }

  if (floating && floatState.mode === 'compact') {
    return (
      <section
        className="float-pill"
        aria-label="知枝悬浮采集（拖动可贴边隐藏，悬停或拖入内容展开）"
        data-tauri-drag-region
        {...dropHandlers}
      >
        <div className="brand" data-tauri-drag-region>
          <BrandMark />
          <strong>知枝采集</strong>
        </div>
      </section>
    )
  }

  return (
    <section className={floating ? 'float' : 'capture'} aria-label="收集文字或文件">
      {floating ? (
        <header className="float-bar">
          <div className="brand" data-tauri-drag-region><BrandMark /><strong>知枝采集</strong></div>
          <div className="float-bar-actions">
            <button className="float-mini-btn" type="button" onClick={() => windowAction('show_inbox')}>收件箱</button>
            <button className="float-mini-btn" type="button" onClick={() => windowAction('hide_float')}>隐藏</button>
          </div>
        </header>
      ) : null}
      <div
        className="drop-surface"
        data-dragging={dragging}
        tabIndex={0}
        role="group"
        aria-label="拖入文字或文件，也可在此粘贴纯文本"
        {...dropHandlers}
      >
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" aria-hidden="true">
          <path d="M12 3v11m-4-4 4 4 4-4M4 15v5h16v-5" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
        <div>
          <strong>{busy ? '正在保存…' : dragging ? '松开即可收集' : floating ? '拖入文字或文件' : '拖文字或文件到这里'}</strong>
          {!floating ? <p>文字、TXT、MD、PNG、JPEG、WebP · 按设置自动上传</p> : null}
        </div>
        {!floating ? (
          <>
            <input ref={fileInput} hidden type="file" accept={acceptedFiles} multiple onChange={(event) => {
              const files = Array.from(event.currentTarget.files ?? [])
              event.currentTarget.value = ''
              if (files.length) void run(() => collectFiles(files))
            }} />
            <button className="quiet-button" type="button" disabled={busy} onClick={() => fileInput.current?.click()}>选择文件</button>
          </>
        ) : null}
      </div>
      {!floating || uploadNotice || status ? (
        <div className="capture-footer">
          <p className={(uploadNotice?.error ?? false) || (status?.skipped ?? 0) > 0 ? 'error' : 'hint'} role="status" title={uploadNotice?.message ?? status?.message}>
            {uploadNotice?.message ?? status?.message ?? '也可粘贴文字。资料先存本机，按设置自动上传并保留收件箱副本。'}
          </p>
        </div>
      ) : null}
    </section>
  )
}
