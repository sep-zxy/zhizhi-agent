import { useEffect, useRef, useState } from 'react'
import { Link } from 'react-router'
import { ChatWorkbench, type ChatWorkbenchProps } from './components/business/ChatWorkbench.tsx'
import { MeadowFace } from './Meadow.tsx'

export function FloatingAssistant({ docked, ...props }: ChatWorkbenchProps & { docked?: boolean }) {
  const [phase, setPhase] = useState<'idle' | 'open' | 'closed'>('idle')
  const [left, setLeft] = useState(false)
  const origin = useRef<number | null>(null)
  const dragged = useRef(false)
  const orb = useRef<HTMLButtonElement>(null)
  const panel = useRef<HTMLElement>(null)
  const open = phase === 'open'

  function close() {
    setPhase('closed')
    orb.current?.focus({ preventScroll: true })
  }

  useEffect(() => {
    if (!open) return
    panel.current?.querySelector('textarea')?.focus({ preventScroll: true })
    function escape(event: KeyboardEvent) {
      if (event.key === 'Escape' && !event.defaultPrevented && !document.querySelector('dialog[open],[role=listbox]')) close()
    }
    document.addEventListener('keydown', escape)
    return () => document.removeEventListener('keydown', escape)
  }, [open])

  return <>
    <button ref={orb} type="button" className={docked ? 'meadow-orb dock-chat' : 'meadow-orb'}
      data-left={left || undefined} aria-label="问知枝" title={docked ? '问知枝' : '问知枝 · 可以拖到另一侧'}
      aria-controls="assistant-dialog" aria-expanded={open}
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
        else setPhase('open')
      }}>
      <MeadowFace/>
    </button>
    <aside id="assistant-dialog" ref={panel} className="meadow-assistant" inert={!open} aria-label="问知枝">
      <header className="row-between">
        <h2>问知枝</h2>
        <Link className="text-btn" to="/chat">完整对话 ↗</Link>
        <button className="icon-btn" aria-label="收起对话" onClick={close}>×</button>
      </header>
      {phase !== 'idle' && <ChatWorkbench {...props} compact />}
    </aside>
  </>
}
