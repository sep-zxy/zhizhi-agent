import { useLayoutEffect, useRef, useState } from 'react'
import { Link } from 'react-router'
import { ChatWorkbench, type ChatWorkbenchProps } from './components/business/ChatWorkbench.tsx'

export function FloatingAssistant(props: ChatWorkbenchProps) {
  const [phase, setPhase] = useState<'closed' | 'open' | 'closing'>('closed')
  const dialogRef = useRef<HTMLDialogElement>(null)
  const panelRef = useRef<HTMLDivElement>(null)

  useLayoutEffect(() => {
    const dialog = dialogRef.current
    const panel = panelRef.current
    if (!dialog || !panel || phase === 'closed') return
    if (phase === 'open') {
      if (!dialog.open) {
        dialog.showModal()
        dialog.querySelector<HTMLTextAreaElement>('textarea')?.focus({ preventScroll: true })
      }
      return
    }

    // Keep the native modal and its focus trap until the panel finishes shrinking.
    let cancelled = false
    const transitions = panel.getAnimations().map(animation => animation.finished)
    void Promise.allSettled(transitions).then(() => {
      if (!cancelled) dialog.close()
    })
    return () => { cancelled = true }
  }, [phase])

  return <>
    <button className="assistant-orb chat-launcher" aria-label="打开全局 AI 对话"
      aria-haspopup="dialog" aria-controls="assistant-dialog" aria-expanded={phase !== 'closed'}
      onClick={() => setPhase('open')}/>
    <dialog id="assistant-dialog" ref={dialogRef} className="chat-dialog" aria-label="AI 对话" data-phase={phase}
      onCancel={(event) => {
        event.preventDefault()
        setPhase('closing')
      }}
      onClose={(event) => {
        if (!event.currentTarget.open) setPhase('closed')
      }}>
      <div className="chat-panel" ref={panelRef}>
        <div className="row-between">
          <Link className="text-btn" to="/chat">打开问答页 ↗</Link>
          <button className="icon-btn" aria-label="关闭对话" onClick={() => setPhase('closing')}>×</button>
        </div>
        {phase !== 'closed' && <ChatWorkbench {...props} compact />}
      </div>
      <button className="assistant-orb" aria-label={phase === 'closing' ? '展开 AI 对话' : '收起 AI 对话'}
        aria-controls="assistant-dialog" aria-expanded={phase === 'open'}
        onClick={() => setPhase(phase === 'closing' ? 'open' : 'closing')}/>
    </dialog>
  </>
}
