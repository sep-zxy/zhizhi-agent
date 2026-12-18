import { MeadowSelect } from './MeadowSelect.tsx'
import { useState, type CSSProperties, type KeyboardEvent } from 'react'

interface PaginatorProps {
  pages: readonly { id: string, label: string }[]
  index: number
  onSelect: (id: string) => void
}

function point(angle: number) {
  const radians = angle * Math.PI / 180
  return `${(20 + 15 * Math.cos(radians)).toFixed(3)} ${(20 + 15 * Math.sin(radians)).toFixed(3)}`
}

export function CircularPaginator({ pages, index, onSelect }: PaginatorProps) {
  const [hover, setHover] = useState<number | null>(null)
  const [focus, setFocus] = useState<number | null>(null)
  const count = pages.length
  // Small arcs cannot provide individually usable touch targets in a long deck.
  if (count > 8) return <label className="deck-jump">
    {index + 1}/{count}
    <MeadowSelect aria-label="跳转到指定卡片或题目" value={pages[index]?.id} onChange={event => onSelect(event.target.value)}>
      {pages.map((page, i) => <option value={page.id} key={page.id}>{i + 1} · {page.label}</option>)}
    </MeadowSelect>
  </label>
  const step = 360 / count
  const gap = Math.min(16, step * 0.4)
  const arc = 15 * gap * Math.PI / 180
  const activeWidth = Math.min(3.5, arc * 0.95)
  const style = {
    '--segment-width': Math.min(3, activeWidth),
    '--segment-active-width': activeWidth,
    '--segment-hover-width': Math.min(4, arc * 0.98),
    '--segment-hit-width': Math.min(8, 15 * step * Math.PI / 180 * 0.8),
  } as CSSProperties
  const next = pages[(index + 1) % count]
  if (!next) return null

  function onKeyDown(event: KeyboardEvent<SVGGElement>, id: string, segment?: number) {
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault()
      onSelect(id)
    } else if (segment !== undefined && ['ArrowUp', 'ArrowLeft', 'ArrowDown', 'ArrowRight'].includes(event.key)) {
      event.preventDefault()
      const direction = event.key === 'ArrowUp' || event.key === 'ArrowLeft' ? -1 : 1
      const controls = event.currentTarget.ownerSVGElement?.querySelectorAll<SVGGElement>('[data-segment]')
      controls?.[(segment + direction + count) % count]?.focus()
    }
  }

  return <span className="circular-paginator-wrap">
    <svg className="circular-paginator" viewBox="0 0 40 40" role="group" aria-label={`卡片分页，当前第 ${index + 1} 项，共 ${count} 项`}
      style={style}>
      <rect width="40" height="40" fill="transparent" pointerEvents="all"/>
      <circle className="circular-paginator-surface" cx="20" cy="20" r="20"/>
      {pages.map((page, i) => {
        const start = -90 + i * step + gap / 2
        const end = start + step - gap
        const path = `M ${point(start)} A 15 15 0 ${end - start > 180 ? 1 : 0} 1 ${point(end)}`
        const label = `切换到第 ${i + 1} 项：${page.label}`
        return <g key={page.id} className="circular-paginator-control" data-segment="" data-pager-key={page.id} tabIndex={0}
          role="button" aria-label={label} aria-current={index === i ? 'page' : undefined}
          onPointerEnter={() => setHover(i)} onPointerLeave={() => setHover(null)} onFocus={() => setFocus(i)} onBlur={() => setFocus(null)}
          onClick={() => onSelect(page.id)} onKeyDown={event => onKeyDown(event, page.id, i)}>
          <title>{label}</title><path className="circular-paginator-hit" d={path}/><path className="circular-paginator-segment" d={path}/>
        </g>
      })}
      <g className="circular-paginator-control circular-paginator-center" data-pager-key="next" role="button" tabIndex={0}
        aria-label={`下一项：${next.label}`} onClick={() => onSelect(next.id)} onKeyDown={event => onKeyDown(event, next.id)}>
        <title>下一项：{next.label}</title><circle cx="20" cy="20" r="10"/>
        <text x="20" y="20" aria-hidden="true">{(hover ?? focus ?? index) + 1}/{count}</text>
      </g>
    </svg>
  </span>
}
