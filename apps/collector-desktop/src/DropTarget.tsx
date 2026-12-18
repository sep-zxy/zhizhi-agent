import { invoke } from '@tauri-apps/api/core'
import { useEffect, useRef, useState, type ReactElement } from 'react'
import { BrandMark } from './brand.tsx'
import { acceptedFiles, collectDrop, collectFiles, collectText, errorMessage, type CaptureResult } from './capture.ts'

export function DropTarget({ floating = false }: { readonly floating?: boolean }): ReactElement {
  const [dragging, setDragging] = useState(false)
  const [busy, setBusy] = useState(false)
  const [status, setStatus] = useState<CaptureResult | null>(null)
  const active = useRef(false)
  const fileInput = useRef<HTMLInputElement>(null)

  useEffect(() => {
    if (!status || status.skipped) return
    const timer = window.setTimeout(() => setStatus(null), 4000)
    return () => window.clearTimeout(timer)
  }, [status])

  async function run(action: () => Promise<CaptureResult>): Promise<void> {
    if (active.current) return
    active.current = true
    setBusy(true)
    setStatus(null)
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

  return (
    <section className={floating ? 'float' : 'capture'} aria-label="收集文字或文件">
      {floating ? (
        <header className="float-bar">
          <div className="brand" data-tauri-drag-region><BrandMark /><strong>知枝采集</strong></div>
          <button className="quiet-button" type="button" onClick={() => windowAction('hide_float')}>隐藏</button>
        </header>
      ) : null}
      <div
        className="drop-surface"
        data-dragging={dragging}
        tabIndex={0}
        role="group"
        aria-label="拖入文字或文件，也可在此粘贴纯文本"
        onDragOver={(event) => {
          event.preventDefault()
          event.dataTransfer.dropEffect = busy ? 'none' : 'copy'
          setDragging(!busy)
        }}
        onDragLeave={(event) => {
          if (!(event.relatedTarget instanceof Node) || !event.currentTarget.contains(event.relatedTarget)) setDragging(false)
        }}
        onDrop={(event) => {
          event.preventDefault()
          setDragging(false)
          const data = event.dataTransfer
          void run(() => collectDrop(data))
        }}
        onPaste={(event) => {
          const text = event.clipboardData.getData('text/plain')
          event.preventDefault()
          void run(async () => {
            await collectText(text)
            return { message: '已收集粘贴的文字。', skipped: 0 }
          })
        }}
      >
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" aria-hidden="true">
          <path d="M12 3v11m-4-4 4 4 4-4M4 15v5h16v-5" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
        <div><strong>{busy ? '正在保存到本机…' : dragging ? '松开即可收集' : '拖文字或文件到这里'}</strong><p>{floating ? '文字、文本文件、图片' : '文字、TXT、MD、PNG、JPEG、WebP'}</p></div>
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
      <div className="capture-footer">
        <p className={status?.skipped ? 'error' : 'hint'} role="status" title={status?.message}>
          {status?.message ?? (floating ? '也可粘贴文字 · 仅在本机保存' : '也可粘贴文字。收件箱总容量 100 MiB。')}
        </p>
        {floating ? <button className="quiet-button" type="button" onClick={() => windowAction('show_inbox')}>收件箱</button> : null}
      </div>
    </section>
  )
}
