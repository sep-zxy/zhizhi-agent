import { useEffectEvent, useLayoutEffect, useRef, useState, type CSSProperties, type PointerEvent, type ReactNode } from 'react'
import { CircularPaginator } from './CircularPaginator.tsx'

export interface StackPage {
  id: string
  label: string
  title: string
  eyebrow: string
  content: ReactNode
  faceClass?: string
}

interface CardStackProps {
  pages: readonly [StackPage, ...StackPage[]]
  selected: string
  onSelect: (id: string) => void
  paginator?: boolean
  rearHint?: string
}

const dragThreshold = 70

export function CardStack({ pages, selected, onSelect, paginator, rearHint }: CardStackProps) {
  const index = Math.max(0, pages.findIndex(page => page.id === selected))
  const current = pages[index] ?? pages[0]
  const next = pages[(index + 1) % pages.length] ?? pages[0]
  const stacked = pages.length > 1
  const stack = useRef<HTMLElement>(null)
  const pointer = useRef<{ id: number, start: number } | null>(null)
  const restoreFocus = useRef<string | null>(null)
  const [distance, setDistance] = useState<number | null>(null)
  const [leaving, setLeaving] = useState<{ from: string, to: string, direction: number } | null>(null)
  const [entering, setEntering] = useState<string | null>(null)
  const targetExists = pages.some(page => page.id === leaving?.to)

  function selectPage(id: string) {
    const focused = document.activeElement
    if (focused instanceof SVGElement && stack.current?.contains(focused)) {
      restoreFocus.current = focused.dataset.pagerKey ?? null
    }
    onSelect(id)
  }

  const finish = useEffectEvent((id: string) => {
    setLeaving(null)
    setEntering(id)
    selectPage(id)
  })

  useLayoutEffect(() => {
    if (!leaving) return
    if (leaving.from !== current.id || !targetExists) {
      setLeaving(null)
      return
    }
    const timer = window.setTimeout(() => finish(leaving.to), 280)
    return () => window.clearTimeout(timer)
  }, [leaving, current.id, targetExists])

  useLayoutEffect(() => {
    pointer.current = null
    setDistance(null)
    const key = restoreFocus.current
    if (key) {
      stack.current?.querySelector<SVGElement>(`[data-pager-key="${CSS.escape(key)}"]`)?.focus({ preventScroll: true })
      restoreFocus.current = null
    }
  }, [current.id])

  function turn(id: string, direction = 1) {
    if (leaving || id === current.id) return
    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) selectPage(id)
    else setLeaving({ from: current.id, to: id, direction })
  }

  function startDrag(event: PointerEvent<HTMLHeadingElement>) {
    if (!stacked || leaving || pointer.current || event.button !== 0 || !event.isPrimary) return
    pointer.current = { id: event.pointerId, start: event.clientX }
    event.currentTarget.setPointerCapture(event.pointerId)
    setDistance(0)
  }

  function moveDrag(event: PointerEvent<HTMLHeadingElement>) {
    if (pointer.current?.id === event.pointerId) setDistance(event.clientX - pointer.current.start)
  }

  function endDrag(event: PointerEvent<HTMLHeadingElement>, cancelled = false) {
    if (pointer.current?.id !== event.pointerId) return
    const dx = event.clientX - pointer.current.start
    pointer.current = null
    setDistance(null)
    if (cancelled || Math.abs(dx) < dragThreshold) return
    const target = pages[(index - Math.sign(dx) + pages.length) % pages.length]
    if (target) turn(target.id, Math.sign(dx))
  }

  const progress = leaving ? 1 : Math.min(Math.abs(distance ?? 0) / dragThreshold, 1)
  const limit = distance !== null && window.innerWidth < 900 ? 24 : 220
  const dx = Math.max(-limit, Math.min(limit, distance ?? 0))
  const style = {
    '--stack-drag-x': `${dx}px`,
    '--stack-drag-rotation': `${dx / 35}deg`,
    '--stack-rear-angle': `${-2.5 * (1 - progress)}deg`,
    '--stack-backing-angle': `${2.2 * (1 - progress)}deg`,
    '--stack-rear-scale': 0.97 + 0.03 * progress,
    '--stack-backing-scale': 0.94 + 0.03 * progress,
  } as CSSProperties
  const dragClass = distance === null ? '' : 'is-dragging'
  const exitClass = leaving ? (leaving.direction < 0 ? 'is-leaving-left' : 'is-leaving-right') : ''

  return <article ref={stack} style={style}
    className={`card-stack ${stacked ? '' : 'single-page'} ${leaving ? 'is-switching' : ''} ${dragClass}`}>
    <div key={current.id} className={`glass stack card-stack-front ${current.faceClass ?? ''} ${exitClass} ${dragClass}`}>
      <div className={`stack grow face-content ${entering === current.id ? 'turning' : ''}`}
        onAnimationEnd={(event) => { if (event.target === event.currentTarget) setEntering(null) }}>
        <span className="eyebrow">{current.eyebrow}</span>
        <div className="card-stack-heading">
          <h1 className="card-title card-drag-handle" onPointerDown={startDrag} onPointerMove={moveDrag}
            onPointerUp={event => endDrag(event)} onPointerCancel={event => endDrag(event, true)}
            onLostPointerCapture={event => endDrag(event, true)}>{current.title}</h1>
          {paginator && stacked && <CircularPaginator pages={pages} index={index} onSelect={turn}/>}
        </div>
        {current.content}
        {paginator && index > 0 && <button type="button" className="btn compact self-start"
          onClick={() => turn(pages[0].id)}>返回原文</button>}
      </div>
    </div>
    {stacked && <>
      <div className="card-stack-backing" aria-hidden="true"/>
      <button type="button" className="card-stack-switch" aria-label={`切换到${next.label}`} onClick={() => turn(next.id)}>
        <span className="card-stack-rear-preview" aria-hidden="true">
          <span className="eyebrow">{paginator ? 'NEXT / 下一张' : next.eyebrow}</span>
          <span className="card-title">{next.title}</span>
        </span>
        <span className="card-stack-rear-bottom"><span className="card-stack-switch-title">{next.label}</span>
          <span className="card-stack-switch-hint">{rearHint && `${rearHint} · `}点击切换 ↗</span>
        </span>
      </button>
    </>}
  </article>
}
