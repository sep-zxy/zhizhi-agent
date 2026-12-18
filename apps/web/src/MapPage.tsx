import { useLayoutEffect, useRef, useState } from 'react'
import { Link, useSearchParams } from 'react-router'
import { kindLabel, kindNames, mapEdges, mapItem, mapKeys, neighbors, visibleMapKeys, type MapKey } from './mapExample.ts'
import { exampleCards } from './exampleKnowledge.ts'

const origin = { x: 0, y: 0 }

export function MapPage() {
  const [params] = useSearchParams()
  const initial = mapKeys.find(key => key === params.get('node'))
  const [selected, setSelected] = useState<MapKey>(initial ?? 'engineering')
  const [depth, setDepth] = useState(initial ? 1 : 0)
  const [zoom, setZoom] = useState(1)
  const [pan, setPan] = useState(origin)
  const [fit, setFit] = useState(1)
  const canvas = useRef<HTMLDivElement>(null)
  const dragStart = useRef<typeof origin | null>(null)
  const status = useRef<HTMLDivElement>(null)

  useLayoutEffect(() => {
    const element = canvas.current
    if (!element) return
    const observer = new ResizeObserver(() => {
      setFit(Math.min(element.clientWidth / 1000, element.clientHeight / 540))
    })
    observer.observe(element)
    return () => observer.disconnect()
  }, [])

  function resetView() {
    setPan(origin)
    setZoom(1)
  }

  function changeView(key: MapKey, nextDepth: number) {
    setSelected(key)
    setDepth(nextDepth)
    resetView()
    status.current?.focus({ preventScroll: true })
  }

  const selectedItem = mapItem(selected)
  const direct = neighbors(selected)
  const visible = visibleMapKeys(selected, depth)
  const others = visible.filter(key => key !== selected)
  function position(key: MapKey) {
    if (depth === 0) return mapItem(key)
    if (key === selected) return { x: 50, y: 50 }
    const angle = others.indexOf(key) * 2 * Math.PI / others.length - Math.PI / 2
    return { x: 50 + 37 * Math.cos(angle), y: 50 + 36 * Math.sin(angle) }
  }
  function nodeButton(key: MapKey, caption: string) {
    return (
      <button key={key} className="list-button small" onClick={() => changeView(key, 1)}>
        {mapItem(key).title}<span className="caption muted">{caption}</span>
      </button>
    )
  }
  const groups = new Map<string, MapKey[]>()
  for (const key of depth ? others : visible) {
    const title = depth ? direct.find(item => item.key === key)?.relation ?? '更多关联' : kindNames[mapItem(key).kind]
    const group = groups.get(title)
    if (group) group.push(key)
    else groups.set(title, [key])
  }

  return (
    <div className="map-layout">
      <section className="glass stack" aria-label="知识地图">
        <div className="map-status" role="status" tabIndex={-1} ref={status}>
          {depth ? `以「${selectedItem.title}」为中心 · ${depth} 层关联 · ${visible.length} 个节点` : `全图视图 · ${mapKeys.length} 个节点`}
          <span>示例地图</span>
        </div>
        <div className="map-display">
          <div className="map-view-actions" role="group" aria-label="地图视图">
            <button className="icon-btn" aria-label="聚焦当前节点" title="聚焦当前节点" onClick={() => changeView(selected, 1)}>
              <svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="6"/><circle cx="12" cy="12" r="2"/><path d="M12 2v3m0 14v3M2 12h3m14 0h3"/></svg>
            </button>
            <button className="icon-btn" aria-label="展开更多关联" title="展开更多关联" disabled={!depth || visible.length === mapKeys.length}
              onClick={() => changeView(selected, depth + 1)}>
              <svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="6" cy="12" r="2.5"/><circle cx="18" cy="5" r="2.5"/><circle cx="18" cy="19" r="2.5"/><path d="m8 11 8-5m-8 7 8 5"/></svg>
            </button>
            <button className="icon-btn" aria-label="返回全图" title="返回全图" disabled={!depth} onClick={() => changeView(selected, 0)}>
              <svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="9"/><ellipse cx="12" cy="12" rx="4" ry="9"/><path d="M3 12h18"/></svg>
            </button>
          </div>
          <div className="map-canvas grow" ref={canvas} role="region" aria-label="可拖动的知识关系图"
            onPointerDown={(event) => {
              if (!event.isPrimary || event.button !== 0 || (event.target instanceof Element && event.target.closest('button'))) return
              dragStart.current = { x: event.clientX - pan.x, y: event.clientY - pan.y }
              event.currentTarget.setPointerCapture(event.pointerId)
            }}
            onPointerMove={(event) => {
              const start = dragStart.current
              if (event.isPrimary && start) setPan({ x: event.clientX - start.x, y: event.clientY - start.y })
            }}
            onLostPointerCapture={() => { dragStart.current = null }}
          >
            <div className="map-stage" style={{ transform: `translate(-50%, -50%) translate(${pan.x}px, ${pan.y}px) scale(${fit * zoom})` }}>
              <svg width="1000" height="540" aria-hidden="true">
                {mapEdges.filter(edge => visible.includes(edge.from) && visible.includes(edge.to)).map((edge) => {
                  const a = position(edge.from)
                  const b = position(edge.to)
                  const linked = edge.from === selected || edge.to === selected
                  return <line key={`${edge.from}-${edge.to}`} className={`map-line ${edge.kind} ${linked ? 'linked' : ''}`}
                    x1={a.x * 10} y1={a.y * 5.4} x2={b.x * 10} y2={b.y * 5.4} />
                })}
              </svg>
              {visible.map((key) => {
                const item = mapItem(key)
                const { x, y } = position(key)
                const size = item.kind === 'topic' ? Math.min(168, 138 + neighbors(key).length * 10) : undefined
                const caption = depth && key === selected ? '当前探索中心' : kindLabel(key)
                return (
                  <button key={key} className={`map-node ${item.kind}`} aria-pressed={key === selected}
                    style={{ left: `${x}%`, top: `${y}%`, width: size, height: size }} onClick={() => changeView(key, 1)}>
                    {item.title}<span className="caption">{caption}</span>
                  </button>
                )
              })}
            </div>
            <div className="map-controls">
              <button className="icon-btn" aria-label="缩小地图" disabled={zoom <= 0.6} onClick={() => setZoom(Math.max(0.6, zoom - 0.2))}>−</button>
              <button className="icon-btn" aria-label="放大地图" disabled={zoom >= 2} onClick={() => setZoom(Math.min(2, zoom + 0.2))}>＋</button>
              <button className="btn compact" onClick={resetView}>复位</button>
            </div>
          </div>
          <div className="map-mobile-view stack">
            {depth > 0 && <div className="map-mobile-focus"><span className="caption">当前探索中心</span><h2>{selectedItem.title}</h2></div>}
            {Array.from(groups, ([title, keys]) => (
              <section key={title} className="stack"><h3>{title}</h3>{keys.map(key => nodeButton(key, kindLabel(key)))}</section>
            ))}
          </div>
        </div>
        <details className="map-list"><summary>以列表查看{depth ? '当前视图' : '所有'}节点</summary>
          <div className="stack">{visible.map(key => nodeButton(key, kindLabel(key)))}</div>
        </details>
      </section>
      <aside className="glass stack map-detail" aria-label="节点详情">
        <span className="eyebrow">{kindLabel(selected)}</span>
        <h2>{selectedItem.title}</h2>
        <p className="small muted">{selectedItem.description}</p>
        {selectedItem.card && <p className="small muted">学习状态 · {exampleCards[selectedItem.card].status}</p>}
        <hr/><h3>{selectedItem.kind === 'topic' ? '主题知识' : '相关节点'}</h3>
        <div className="stack grow map-related">{direct.map(node => nodeButton(node.key, node.relation))}</div>
        {selectedItem.kind === 'topic' && <Link className="btn dark" to={`/wiki?topic=${selectedItem.title}`}>查看主题知识 →</Link>}
        {selectedItem.card && <Link className="btn dark" to={`/wiki?card=${selectedItem.card}`}>打开知识卡 →</Link>}
        {selectedItem.kind === 'concept' && <Link className="btn dark" to={`/search?q=${selectedItem.title}`}>查找相关知识 →</Link>}
        {selectedItem.kind === 'gap' && <details className="recommendation"><summary className="btn green">预览推荐</summary>
          <p className="small">主动取消表示调用方已不再需要结果。沿调用链传递取消信号，停止后续工作，并在退出时释放资源。</p>
        </details>}
      </aside>
    </div>
  )
}
