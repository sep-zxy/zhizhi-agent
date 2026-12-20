import { useMemo, useRef, useState } from 'react'
import { Link, useSearchParams } from 'react-router'
import { buildTopicTree } from '@zhizhi/client-core'
import type { WikiCardSummary, WikiTopic } from '@zhizhi/contracts'
import { MeadowHero } from '../Meadow.tsx'
import { MeadowSelect } from '../MeadowSelect.tsx'
import { kinds, Pages, Preview, progressKey, progressNames,
  ShelfCard, ShelfIcon, useReturnPosition } from './WikiShelf.tsx'
import { PracticeHistory } from './WikiPractice.tsx'
import { WikiTopicReport } from './WikiTopicReport.tsx'
import { WikiConfirm, cardUrl, LibraryTabs, LoginPrompt, ReadingStatus, useAction, useReading, type LibraryAccess, type WikiProps } from './WikiShared.tsx'
import { Icon } from '../components/ui/index.tsx'
import { MarkdownPreview } from '../components/business/MarkdownPreview.tsx'

function TopicEditor({ api, token, topics, topic, done }: LibraryAccess & {
  topics: WikiTopic[]
  topic: WikiTopic | undefined
  done: (topic?: WikiTopic) => void
}) {
  const [original] = useState(topic)
  const [title, setTitle] = useState(original?.title ?? '')
  const [guide, setGuide] = useState(original?.guideMarkdown ?? '')
  const [parent, setParent] = useState<string>(original?.parentTopicId ?? '')
  const tree = useMemo(() => buildTopicTree(topics), [topics])
  const parentTopicId = topics.find(t => t.id === parent)?.id ?? null
  const changes = {
    ...(title.trim() !== original?.title ? { title: title.trim() } : {}),
    ...(guide !== original?.guideMarkdown ? { guideMarkdown: guide } : {}),
    ...(parentTopicId !== original?.parentTopicId ? { parentTopicId } : {}),
  }
  const { busy, run, failure } = useAction()
  return <form className="stack wiki-editor unit" onSubmit={(event) => {
    event.preventDefault()
    void run(async () => {
      done(original ? await api.saveWikiTopic(token, changes, original.id)
        : await api.saveWikiTopic(token, { title, guideMarkdown: guide, parentTopicId }))
    })
  }}>
    <label>主题名称<input className="input" required value={title} onChange={e => setTitle(e.target.value)}/></label>
    <label>上级主题<MeadowSelect aria-label="上级主题" className="input" value={parent} onChange={e => setParent(e.target.value)}>
      <option value="">无</option>
      {tree.entries.filter(([id]) => id === original?.parentTopicId || tree.canParent(id, original?.id))
        .map(([id, path]) => <option value={id} key={id}>{path}</option>)}
    </MeadowSelect></label>
    <label>主题导读<textarea className="input" rows={3} value={guide} placeholder="留空后，AI 整理主题时会根据知识卡生成导读"
      onChange={e => setGuide(e.target.value)}/></label>
    {failure}
    <div className="wrap">
      <button className="btn compact dark" type="submit" disabled={!title.trim() || busy || !Object.keys(changes).length}>保存主题</button>
      {topic && <WikiConfirm label="删除主题" busy={busy} message={`确定删除主题“${topic.title}”？知识卡仍将保留。`}
        confirm={() => void run(async () => {
          await api.deleteWikiTopic(token, topic.id)
          done()
        })}/>}
    </div>
  </form>
}

function CardReport({ api, token }: LibraryAccess) {
  const check = useReading('lint', () => api.lintWiki(token))
  if (!check.data) return <ReadingStatus state={check}/>
  const report = check.data
  return <section className="wiki-report">
    <div className="row-between"><span>已检查 {report.scannedCardCount} 张知识卡</span><button className="btn compact" onClick={check.refresh}>重新检查</button></div>
    <details className="wiki-findings">
      <summary>内容相似 <small>{report.duplicatePairs.length} 组</small></summary>
      {report.duplicatePairs.map(pair => <div className="wiki-pair" key={pair.cardAId + pair.cardBId}>
        <small>{Math.round(pair.similarity * 100)}%</small>
        <Link state={{ shelf: true }} to={cardUrl(pair.cardAId)}>{pair.cardATitle} ↗</Link>
        <Link state={{ shelf: true }} to={cardUrl(pair.cardBId)}>{pair.cardBTitle} ↗</Link>
      </div>)}
      {!report.duplicatePairs.length && <p>没有发现相似的知识卡。</p>}
    </details>
    {([['建议拆分', report.oversizedCards], ['未关联其他卡片', report.orphanCards], ['缺少来源', report.unsourcedCards]] as const)
      .map(([name, items]) => <details className="wiki-findings" key={name}>
        <summary>{name} <small>{items.length} 张</small></summary>
        {items.map(item => <Link state={{ shelf: true }} key={item.cardId} to={cardUrl(item.cardId)}>{item.title} ↗</Link>)}
        {!items.length && <p>没有需要处理的卡片。</p>}
      </details>)}
  </section>
}

function Directory({ api, token, todos }: LibraryAccess & { todos: boolean }) {
  const [params, setParams] = useSearchParams()
  const [editor, setEditor] = useState<'create' | 'edit'>()
  const [preview, setPreview] = useState<WikiCardSummary>()
  const field = useRef<HTMLInputElement>(null)
  const [more, setMore] = useState(false)
  const query = params.get('q') ?? ''
  const topics = useReading('topics', () => api.listWikiTopics(token))
  const cards = useReading(query.trim(), () => api.listWikiCards(token, query.trim()), query.trim() ? 250 : 0)
  const stats = useReading('stats', () => api.quizStats(token))
  const state = new Map(stats.data?.map(item => [item.cardId, item]))
  const topic = topics.data?.find(t => t.id === params.get('topic'))
  const uncategorized = params.get('topic') === 'none'
  const tree = useMemo(() => buildTopicTree(topics.data ?? []), [topics.data])
  const list = params.get('layout') === 'list'
  const order = params.get('sort') || (query.trim() ? 'relevance' : 'updated')
  const period = Number(params.get('recent'))
  const kind = params.get('kind')
  const progress = params.get('progress')
  const filtered = !!(kind || progress || topic || uncategorized || period || query)
  const now = Date.now()
  const { all, groups } = tree.groupCards((cards.data ?? []).filter((card) => {
    if (!todos) return true
    const stage = progressKey(card, state.get(card.id))
    return stage === 'ready' || stage === 'reviewing'
  }))
  const selectedTopic = uncategorized ? 'none' : topic?.id ?? ''
  const collection = selectedTopic ? groups.get(selectedTopic) ?? [] : all
  const visible = collection.filter((card) => {
    if (kind && card.cardKind !== kind) return false
    if (period && Date.parse(card.updatedAt) < now - period * 86400000) return false
    const stage = progressKey(card, state.get(card.id))
    return !progress || stage === progress
  })
  if (order !== 'relevance') visible.sort((a, b) => {
    if (order === 'title') return a.title.localeCompare(b.title, 'zh-CN')
    if (order === 'created') return b.createdAt.localeCompare(a.createdAt)
    if (order === 'wrong') {
      const difference = (state.get(b.id)?.activeWrongCount ?? 0) - (state.get(a.id)?.activeWrongCount ?? 0)
      if (difference) return difference
    }
    return b.updatedAt.localeCompare(a.updatedAt)
  })
  const topicItems = [
    { id: '', title: '全部主题', count: all.length },
    ...tree.entries.map(([id, title]) => ({ id, title, count: groups.get(id)?.length ?? 0 })),
    { id: 'none', title: '未分类', count: groups.get('none')?.length ?? 0 },
  ]
  const practiceCards = visible.filter(card => card.questionCount > 0)
  const latest = practiceCards.reduce<WikiCardSummary | undefined>((last, card) => {
    const when = state.get(card.id)?.lastAttemptAt
    return when && (!last || when > (state.get(last.id)?.lastAttemptAt ?? '')) ? card : last
  }, undefined)
  const wrongCards = practiceCards.filter(card => state.get(card.id)?.activeWrongCount)
  const untriedCards = practiceCards.filter(card => !state.get(card.id)?.attemptedCount)
  const resume = wrongCards[0] ?? untriedCards[0] ?? latest
  const pageSize = list ? 24 : 12
  const total = Math.ceil(visible.length / pageSize)
  const page = Math.max(1, Math.min(total, Number.parseInt(params.get('page') ?? '1', 10) || 1))
  const start = (page - 1) * pageSize
  const ready = !!(cards.data && topics.data && stats.data)
  useReturnPosition(ready)
  function change(name: string, value: string) {
    const next = new URLSearchParams(params)
    if (name !== 'page') next.delete('page')
    if (value) next.set(name, value)
    else next.delete(name)
    if (name === 'topic') setEditor(undefined)
    void setParams(next, { replace: true })
  }
  function clear() {
    setEditor(undefined)
    void setParams({ ...(todos ? { tab: 'todos' } : {}), ...(list ? { layout: 'list' } : {}) }, { replace: true })
  }
  function refresh() {
    topics.refresh()
    cards.refresh()
    stats.refresh()
  }
  return <>
    <MeadowHero title={todos ? '待学清单' : '知识库'} variant="wiki">
      <div className="wiki-query"><Icon name="search"/>
        <input type="search" ref={field} aria-label="在知识库中查找" placeholder={todos ? '搜索待学卡片' : '搜索知识卡'} value={query}
          onChange={e => change('q', e.target.value)}/>
        {query && <button type="button" className="find-clear" aria-label="清空搜索" onClick={() => {
          change('q', '')
          field.current?.focus()
        }}><Icon name="close"/></button>}
      </div>
    </MeadowHero>
    <section className="meadow-wrap wiki-shelf">
      <div className="wiki-toolbar">
        <LibraryTabs active={todos ? '待学' : '全部知识卡'}/>
        <div className="wiki-result-bar">
          <MeadowSelect className="wiki-topic-picker" aria-label="主题" value={selectedTopic}
            displayValue={topic ? tree.paths.get(topic.id) ?? topic.title : uncategorized ? '未分类' : '全部主题'}
            onChange={e => change('topic', e.target.value)}>
            {topicItems.map(item => <option key={item.id} value={item.id}>{item.title} · {item.count}</option>)}
          </MeadowSelect>
          <button className="wiki-more" aria-label="筛选" title="筛选及管理主题" aria-controls="wiki-filters"
            aria-expanded={more} data-filtered={!!(kind || progress || period)} onClick={() => setMore(!more)}>
            <ShelfIcon name="filter"/><span>{more ? '收起' : '筛选'}</span>
          </button>
          <MeadowSelect className="wiki-order" aria-label="排序" value={order}
            onChange={e => change('sort', e.target.value === 'relevance' ? '' : e.target.value)}>
            {query.trim() && <option value="relevance">相关性</option>}
            <option value="updated">最近更新</option><option value="created">最近收集</option>
            <option value="title">标题顺序</option><option value="wrong">错题优先</option>
          </MeadowSelect>
          <button aria-label={list ? '网格视图' : '列表视图'} title={list ? '网格视图' : '列表视图'}
            onClick={() => change('layout', list ? '' : 'list')}><ShelfIcon name={list ? 'grid' : 'list'}/></button>
        </div>
      </div>
      <div id="wiki-filters" className="wiki-filters" hidden={!more}>
        <MeadowSelect aria-label="卡片类型" value={kind ?? ''} onChange={e => change('kind', e.target.value)}>
          <option value="">全部类型</option>
          {Object.entries(kinds).map(([key, name]) => <option key={key} value={key}>{name}</option>)}
        </MeadowSelect>
        <MeadowSelect aria-label="学习进度" value={progress ?? ''} onChange={e => change('progress', e.target.value)}>
          <option value="">学习进度</option>
          {Object.entries(progressNames).filter(([key]) => !todos || key === 'ready' || key === 'reviewing')
            .map(([key, name]) => <option key={key} value={key}>{name}</option>)}
        </MeadowSelect>
        <MeadowSelect aria-label="更新时间" value={params.get('recent') ?? ''} onChange={e => change('recent', e.target.value)}>
          <option value="">全部时间</option>
          {[7, 30, 90].map(n => <option key={n} value={n}>近 {n} 天</option>)}
        </MeadowSelect>
        <button className="wiki-mobile-topic" onClick={() => setEditor(editor ? undefined : topic ? 'edit' : 'create')}>
          {editor ? '取消' : topic ? '编辑主题' : '＋ 新建主题'}
        </button>
        {topic && !editor && <button className="wiki-mobile-topic" onClick={() => setEditor('create')}>＋ 新建</button>}
        <button onClick={refresh}>刷新</button>
        <Link to="/map"><Icon name="map"/>知识地图</Link>
        <Link to="/sources"><Icon name="plus"/>收集来源</Link>
      </div>
      <div className="wiki-catalog">
        <aside className="wiki-browse">
          {ready && resume && !query && page === 1 && <Link className="wiki-resume" state={{ shelf: true }}
            to={cardUrl(resume.id) + '?face=practice&resume=' + (state.get(resume.id)?.activeWrongCount ? 'wrong' : 'next')}>
            <span>{wrongCards.length ? '复习错题' : latest ? '继续练习' : '开始练习'}</span>
            <strong>{wrongCards.length ? `${wrongCards.length} 张知识卡`
              : untriedCards.length ? `${untriedCards.length} 张未练习` : resume.title}</strong>
            <Icon name="arrow"/>
          </Link>}
          <nav aria-label="按主题浏览" className="wiki-topics">
            {topicItems.map(item => <button key={item.id} aria-pressed={selectedTopic === item.id}
              onClick={() => change('topic', item.id)}>
              <span>{item.title}</span><small>{ready ? item.count : '…'}</small>
            </button>)}
          </nav>
          <div className="wiki-topic-actions">
            {editor ? <button onClick={() => setEditor(undefined)}>取消</button> : <>
              <button onClick={() => setEditor('create')}>＋ 新建主题</button>
              {topic && <button onClick={() => setEditor('edit')}>编辑主题</button>}
            </>}
          </div>
        </aside>
        <div className="wiki-results">
          {editor && topics.data && <TopicEditor api={api} token={token} key={editor + selectedTopic} topics={topics.data}
            topic={editor === 'edit' ? topic : undefined} done={(updated) => {
              refresh()
              change('topic', updated?.id ?? '')
            }}/>}
          {topic?.guideMarkdown && !editor && <details className="wiki-guide"><summary>主题导读</summary>
            <MarkdownPreview api={api} token={token} markdown={topic.guideMarkdown}/></details>}
          {(kind || progress || period > 0 || query) && <div className="wiki-count" aria-live="polite">
            <span>{ready ? `共 ${visible.length} 张` : '读取中'}</span>
            <button onClick={clear}>清除筛选</button>
          </div>}
          {!ready ? <ReadingStatus state={!topics.data ? topics : !cards.data ? cards : stats}/> : visible.length ? <>
            <div className={`wiki-tiles ${list ? 'is-list' : ''}`}>
              {visible.slice(start, start + pageSize).map(card => <ShelfCard key={card.id} card={card}
                topicNames={tree.paths} activeTopic={selectedTopic} chooseTopic={id => change('topic', id)}
                progress={state.get(card.id)} preview={() => setPreview(card)}/>)}
            </div>
            <Pages current={page} total={total} jump={(n) => {
              change('page', String(n))
              window.scrollTo(0, 0)
            }}/>
          </> : <section className="wiki-welcome">
            <img src="/brand/avatar.svg" width="68" height="68" alt="知枝"/>
            <h2>{filtered ? '没有匹配的知识卡' : todos ? '待学清单已完成' : '从第一张知识卡开始'}</h2>
            {filtered && !kind && !progress && !period && !query && <button className="btn dark" onClick={clear}>查看全部</button>}
            {!filtered && <Link className="btn dark" to={todos ? '/wiki' : '/chat'}>{todos ? '返回知识卡' : '收集材料'} →</Link>}
          </section>}
        </div>
      </div>
      {preview && <Preview api={api} token={token} card={preview} close={() => setPreview(undefined)}/>}
    </section>
  </>
}

function Library({ api, token }: LibraryAccess) {
  const [params] = useSearchParams()
  const tab = params.get('tab')
  const history = useReading(tab === 'history' ? 'history' : '', async () => tab === 'history' ? api.listWikiCards(token) : [])
  if (tab !== 'history' && tab !== 'organize') return <Directory api={api} token={token} key={tab} todos={tab === 'todos'}/>
  return <>
    <MeadowHero variant="wiki" title={tab === 'history' ? '练习记录' : '整理知识库'}/>
    <div className="meadow-wrap">
      <LibraryTabs active={tab === 'history' ? '练习记录' : '整理'}/>
      {tab === 'history' ? <section className="wiki-report">
        {history.data ? <PracticeHistory api={api} token={token} cards={history.data}/> : <ReadingStatus state={history}/>}
      </section> : <>
        <WikiTopicReport api={api} token={token}/>
        <CardReport api={api} token={token}/>
      </>}
    </div>
  </>
}

export function WikiPage({ api, session }: WikiProps) {
  return session ? <Library api={api} token={session.accessToken} key={session.user.userId}/> : <LoginPrompt/>
}
