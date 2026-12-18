import { useEffect, useLayoutEffect, useRef } from 'react'
import { Link, useLocation } from 'react-router'
import type { CardLearningState, WikiCardSummary, WikiTopic } from '@zhizhi/contracts'
import { MarkdownPreview } from '../components/business/MarkdownPreview.tsx'
import { Icon, PageJump } from '../components/ui/index.tsx'
import { cardUrl, ReadingStatus, useReading, type LibraryAccess } from './WikiShared.tsx'

export const kinds = { entity: '实体', concept: '概念', playbook: '方法' }
export const progressNames = { ready: '未练过', reviewing: '有错题', done: '已练习', empty: '暂无题目' }
const dateFormat = new Intl.DateTimeFormat('zh-CN', { month: 'short', day: 'numeric', year: 'numeric' })
const paths = {
  grid: 'M3 3h7v7H3zM14 3h7v7h-7zM3 14h7v7H3zM14 14h7v7h-7z',
  list: 'M3 5h1m4 0h13M3 12h1m4 0h13M3 19h1m4 0h13',
  filter: 'M3 6h7m4 0h7M3 18h11m4 0h3M10 3v6M14 15v6',
  entity: 'm12 2 9 5v10l-9 5-9-5V7zM3 7l9 5 9-5M12 12v10',
  concept: 'M8 16C-6 0 30 0 16 16l-1 2H9zM10 21h4M12 18v-6l-2-2m2 2 2-2',
  playbook: 'M4 6l2 2 4-5m3 3h8M4 16l2 2 4-5m3 3h8',
  preview: 'M2 12Q12-3 22 12Q12 27 2 12ZM15 12a3 3 0 1 1-6 0 3 3 0 1 1 6 0',
  practice: 'm15 4 5 5M3 21l5-1L21 7l-4-4L4 16z',
}

export function ShelfIcon({ name }: { name: keyof typeof paths }) {
  return <svg aria-hidden="true" viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor"
    strokeWidth="1.65" strokeLinecap="round" strokeLinejoin="round"><path d={paths[name]}/></svg>
}

export function BookIllustration() {
  return <svg className="wiki-books" viewBox="0 0 130 84" fill="none" aria-hidden="true">
    <g stroke="currentColor" strokeWidth="1.7" strokeLinejoin="round" strokeLinecap="round">
      <path d="M7 76h116" opacity=".35"/>
      <path fill="var(--wiki-sheet)" d="M86 59H29a8 8 0 0 0 0 16h57q-6-8 0-16Z"/>
      <path d="M27 59h58M27 75h59M35 65h29M40 69h36"/>
      <path d="M31 44h70a7 7 0 1 1 0 14H31q6-7 0-14Z" fill="var(--zz-brand-color-accent)"/>
      <path d="M92 44v14m5-14v14M48 51h29M81 53v14l-4-3-4 3V53" fill="var(--wiki-sheet)"/>
      <path d="m81 16-61 13q-7 2-6 9t9 6l61-13q-8-5-3-15Z" fill="var(--wiki-sheet)"/>
      <path d="m28 33 40-9m-18 9 20-4M27 29l3 13M32 28l3 13"/>
      <path d="M96 42q-2-18 10-27m-8 12Q85 28 84 13q14 2 14 14Z"/>
      <path d="M98 25Q97 8 118 5q-1 17-20 20Z" fill="var(--zz-brand-color-accent)"/>
      <path d="M98 25q6-8 13-13M34 7v10m-5-5h10M116 38v6m-3-3h6"/>
    </g>
  </svg>
}

export function progressKey(card: WikiCardSummary, progress?: CardLearningState) {
  if (progress?.activeWrongCount) return 'reviewing'
  if (!card.questionCount) return 'empty'
  return progress?.attemptedCount ? 'done' : 'ready'
}

export function Preview({ api, token, card, close }: LibraryAccess & { card: WikiCardSummary, close: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null)
  const detail = useReading(card.id, () => api.getWikiCard(token, card.id))
  useEffect(() => {
    const element = dialog.current
    element?.showModal()
    return () => element?.close()
  }, [])
  return <dialog ref={dialog} className="wiki-preview" aria-labelledby="preview-title" onCancel={close} onClick={(event) => {
    if (event.target === event.currentTarget) close()
  }}>
    <section>
      <header>
        <span><ShelfIcon name={card.cardKind}/>{kinds[card.cardKind]} · 知识卡预览</span>
        <button aria-label="关闭预览" onClick={close}><Icon name="close"/></button>
      </header>
      <div className="wiki-preview-body">
        <h2 id="preview-title">{card.title}</h2>
        {detail.data ? <MarkdownPreview api={api} token={token} markdown={detail.data.bodyMarkdown}/> : <ReadingStatus state={detail}/>}
      </div>
      <footer>
        <Link state={{ shelf: true }} to={cardUrl(card.id)} className="btn dark">打开知识卡<Icon name="arrow"/></Link>
        <Link state={{ shelf: true }} to={cardUrl(card.id) + '?face=practice'} className="btn"><ShelfIcon name="practice"/>练习</Link>
      </footer>
    </section>
  </dialog>
}

export function ShelfCard({ card, topicNames, progress, preview }: {
  card: WikiCardSummary
  topicNames: Map<WikiTopic['id'], string>
  progress: CardLearningState | undefined
  preview: () => void
}) {
  const category = progressKey(card, progress)
  const names = card.topicIds.map(id => topicNames.get(id)).filter(Boolean)
  const summary = card.summary.replace(/^#+\s*/u, '').replaceAll('**', '')
  return <article className="wiki-tile" data-kind={card.cardKind}>
    <div className="wiki-tile-meta">
      <span className="wiki-kind"><ShelfIcon name={card.cardKind}/>{kinds[card.cardKind]}</span>
      <span className="wiki-tile-topic" title={names.join(' · ')}>{names[0] ?? '未分类'}{names.length > 1 && ` +${names.length - 1}`}</span>
    </div>
    <Link state={{ shelf: true }} to={cardUrl(card.id)} className="wiki-tile-open" title={card.title}>
      <h2>{card.title}</h2>
      {summary && summary !== '核心定义与解决的问题' && <p>{summary}</p>}
    </Link>
    <time dateTime={card.updatedAt}>{dateFormat.format(new Date(card.updatedAt))}{card.questionCount > 0 && ` · ${card.questionCount} 道练习`}</time>
    <div className="wiki-tile-foot">
      <span className="wiki-progress" data-progress={category}>
        {category === 'done' && progress ? `正确率 ${Math.round(progress.accuracy * 100)}%`
          : category === 'reviewing' ? `${progress?.activeWrongCount} 道错题` : progressNames[category]}
      </span>
      <button aria-label={'预览《' + card.title + '》'} title="预览知识卡" onClick={preview}><ShelfIcon name="preview"/>预览</button>
      <Link state={{ shelf: true }} to={cardUrl(card.id) + '?face=practice'} aria-label={'练习《' + card.title + '》'}>
        <ShelfIcon name="practice"/>{card.questionCount ? '练习' : '出题'}
      </Link>
    </div>
  </article>
}

export function Pages({ current, total, jump }: { current: number, total: number, jump: (page: number) => void }) {
  if (total < 2) return null
  const start = Math.max(1, Math.min(current - 2, total - 4))
  return <nav className="wiki-pages" aria-label="分页">
    <button aria-label="上一页" disabled={current <= 1} onClick={() => jump(current - 1)}>‹</button>
    {Array.from({ length: Math.min(total, 5) }, (_, i) => start + i).map(n =>
      <button key={n} aria-current={n === current ? 'page' : undefined} onClick={() => jump(n)}>{n}</button>)}
    <button aria-label="下一页" disabled={current >= total} onClick={() => jump(current + 1)}>›</button>
    <PageJump current={current} total={total} jump={jump}/>
  </nav>
}

let previousPosition: { key: string, top: number } | undefined

export function useReturnPosition(ready: boolean) {
  const { key } = useLocation()
  useLayoutEffect(() => {
    if (!ready) return
    const position = previousPosition
    const frame = window.requestAnimationFrame(() => {
      if (position?.key === key) window.scrollTo(0, position.top)
    })
    return () => {
      window.cancelAnimationFrame(frame)
      previousPosition = { key, top: window.scrollY }
    }
  }, [key, ready])
}
