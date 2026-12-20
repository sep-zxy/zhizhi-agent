import { useEffect, useRef, useState } from 'react'
import { Link, useLocation } from 'react-router'
import { ChatWorkbench, type ChatWorkbenchProps } from './components/business/ChatWorkbench.tsx'
import { MeadowFace } from './Meadow.tsx'

export function FloatingAssistant({ docked, ...props }: ChatWorkbenchProps & { docked?: boolean }) {
  const { key, pathname } = useLocation()
  const [openedAt, setOpenedAt] = useState<string | null>(null)
  const [left, setLeft] = useState(false)
  const origin = useRef<number | null>(null)
  const dragged = useRef(false)
  const orb = useRef<HTMLButtonElement>(null)
  const panel = useRef<HTMLElement>(null)
  const open = openedAt === key

  function close() {
    setOpenedAt(null)
    orb.current?.focus({ preventScroll: true })
  }

  useEffect(() => {
    setOpenedAt(null)
  }, [key])

  useEffect(() => {
    if (!open) return
    // 仅停用底下那个重复的输入区，导航和阅读正文仍可用。
    const backgroundChat = document.querySelector<HTMLElement>('#main-content .meadow-chat-sheet')
    if (backgroundChat) backgroundChat.inert = true
    const input = panel.current?.querySelector('textarea:not(:disabled)') ?? panel.current
    if (input instanceof HTMLElement) input.focus({ preventScroll: true })
    function escape(event: KeyboardEvent) {
      if (event.key === 'Escape' && !event.defaultPrevented && !document.querySelector('dialog[open],[role=listbox]')) close()
    }
    document.addEventListener('keydown', escape)
    return () => {
      document.removeEventListener('keydown', escape)
      if (backgroundChat) backgroundChat.inert = false
    }
  }, [open])

  return <>
    <button ref={orb} type="button" className={docked ? 'meadow-orb dock-chat' : 'meadow-orb'}
      data-left={(!docked && left) || undefined} aria-label="问知枝" title={docked ? '问知枝' : '问知枝 · 可以拖到另一侧'}
      aria-controls="assistant-dialog" aria-expanded={open} aria-haspopup="dialog"
      onPointerDown={(e) => {
        dragged.current = false
        if (docked || e.button !== 0) return
        origin.current = e.clientX
        e.currentTarget.setPointerCapture(e.pointerId)
      }}
      onPointerMove={(e) => {
        if (origin.current === null || !e.currentTarget.hasPointerCapture(e.pointerId)) return
        const distance = e.clientX - origin.current
        if (Math.abs(distance) > 6) dragged.current = true
        if (dragged.current) e.currentTarget.style.translate = distance + 'px'
      }}
      onPointerUp={(e) => {
        if (dragged.current) setLeft(e.clientX < window.innerWidth / 2)
        e.currentTarget.style.translate = ''
        origin.current = null
      }}
      onPointerCancel={(e) => {
        e.currentTarget.style.translate = ''
        origin.current = null
      }}
      onClick={(e) => {
        if (dragged.current && e.detail) return
        if (open) close()
        else setOpenedAt(key)
      }}>
      <MeadowFace/>
    </button>
    <aside id="assistant-dialog" ref={panel} className="meadow-assistant" inert={!open} role="dialog" tabIndex={-1} aria-label="问知枝">
      <header className="row-between">
        <h2>问知枝</h2>
        {pathname !== '/chat' && <Link className="text-btn" to="/chat" onClick={close}>完整对话 ↗</Link>}
        <button className="icon-btn" aria-label="收起对话" onClick={close}>×</button>
      </header>
      {open && <ChatWorkbench {...props} compact />}
    </aside>
  </>
}
