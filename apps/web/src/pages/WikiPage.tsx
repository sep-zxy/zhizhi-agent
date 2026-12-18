import { useState } from 'react'
import { Link, useSearchParams } from 'react-router'
import type { WikiCardSummary, WikiTopic } from '@zhizhi/contracts'
import { MeadowHero } from '../Meadow.tsx'
import { MeadowSelect } from '../MeadowSelect.tsx'
import { kinds, Pages, Preview, progressKey, progressNames,
  ShelfCard, ShelfIcon, useReturnPosition } from './WikiShelf.tsx'
import { PracticeHistory } from './WikiPractice.tsx'
import { WikiConfirm, cardUrl, LibraryTabs, LoginPrompt, ReadingStatus, useAction, useReading, type LibraryAccess, type WikiProps } from './WikiShared.tsx'
import { Icon } from '../components/ui/index.tsx'
import { MarkdownPreview } from '../components/business/MarkdownPreview.tsx'

function TopicEditor({ api, token, topics, topic, done }: LibraryAccess & {
  topics: WikiTopic[]
  topic: WikiTopic | undefined
  done: (topic?: WikiTopic) => void
}) {
  const [title, setTitle] = useState(topic?.title ?? '')
  const [guide, setGuide] = useState(topic?.guideMarkdown ?? '')
  const [parent, setParent] = useState<string>(topic?.parentTopicId ?? '')
  const { busy, run, failure } = useAction()
  return <form className="stack wiki-editor unit" onSubmit={(event) => {
    event.preventDefault()
    void run(async () => {
      done(await api.saveWikiTopic(token, {
        title, guideMarkdown: guide, parentTopicId: topics.find(t => t.id === parent)?.id ?? null,
      }, topic?.id))
    })
  }}>
    <label>主题名称<input className="input" required value={title} onChange={e => setTitle(e.target.value)}/></label>
    <label>上级主题<MeadowSelect aria-label="上级主题" className="input" value={parent} onChange={e => setParent(e.target.value)}>
      <option value="">无</option>
      {topics.filter(t => t.id !== topic?.id).map(t => <option value={t.id} key={t.id}>{t.title}</option>)}
    </MeadowSelect></label>
    <label>主题导读<textarea className="input" rows={3} value={guide} onChange={e => setGuide(e.target.value)}/></label>
    {failure}
    <div className="wrap">
      <button className="btn compact dark" type="submit" disabled={!title.trim() || busy}>保存主题</button>
      {topic && <WikiConfirm label="删除主题" busy={busy} message={`确定删除主题“${topic.title}”？知识卡仍将保留。`}
        confirm={() => void run(async () => {
          await api.deleteWikiTopic(token, topic.id)
          done()
        })}/>}
    </div>
  </form>
}

function Organize({ api, token }: LibraryAccess) {
  const check = useReading('lint', () => api.lintWiki(token))
  if (!check.data) return <ReadingStatus state={check}/>
  const report = check.data
  return <section className="glass stack search-panel wiki-report">
    <div className="row-between"><h2>知识库体检</h2><button className="btn compact" onClick={check.refresh}>重新检查</button></div>
    <p className="small muted">已检查 {report.scannedCardCount} 张知识卡</p>
    <h3>内容相似 · {report.duplicatePairs.length}</h3>
    {report.duplicatePairs.map(pair => <div className="unit" key={pair.cardAId + pair.cardBId}>
      <span className="tag">相似度 {Math.round(pair.similarity * 100)}%</span>
      <Link to={cardUrl(pair.cardAId)}>{pair.cardATitle} ↗</Link>
      <Link to={cardUrl(pair.cardBId)}>{pair.cardBTitle} ↗</Link>
    </div>)}
    {([['建议拆分', report.oversizedCards], ['未关联其他卡片', report.orphanCards], ['缺少来源', report.unsourcedCards]] as const)
      .map(([name, items]) => <div className="stack" key={name}>
        <h3>{name} · {items.length}</h3>
        {items.map(item => <Link key={item.cardId} className="list-button" to={cardUrl(item.cardId)}>{item.title} ↗</Link>)}
      </div>)}
  </section>
}

function Directory({ api, token, todos }: LibraryAccess & { todos: boolean }) {
  const [params, setParams] = useSearchParams()
  const [editor, setEditor] = useState<'create' | 'edit'>()
  const [preview, setPreview] = useState<WikiCardSummary>()
  const [more, setMore] = useState(false)
  const query = params.get('q') ?? ''
  const topics = useReading('topics', () => api.listWikiTopics(token))
  const cards = useReading(query.trim(), () => api.listWikiCards(token, query.trim()), query.trim() ? 250 : 0)
  const stats = useReading('stats', () => api.quizStats(token))
  const state = new Map(stats.data?.map(item => [item.cardId, item]))
  const topic = topics.data?.find(t => t.id === params.get('topic'))
  const uncategorized = params.get('topic') === 'none'
  const topicNames = new Map(topics.data?.map(t => [t.id, t.title]))
  const list = params.get('layout') === 'list'
  const order = params.get('sort') || 'updated'
  const period = Number(params.get('recent'))
  const kind = params.get('kind')
  const progress = params.get('progress')
  const filtered = !!(kind || progress || topic || uncategorized || period || query)
  const now = Date.now()
  const collection = (cards.data ?? []).filter((card) => {
    if (!todos) return true
    const stage = progressKey(card, state.get(card.id))
    return stage === 'ready' || stage === 'reviewing'
  })
  const visible = collection.filter((card) => {
    if (topic && !card.topicIds.includes(topic.id)) return false
    if (uncategorized && card.topicIds.length) return false
    if (kind && card.cardKind !== kind) return false
    if (period && Date.parse(card.updatedAt) < now - period * 86400000) return false
    const stage = progressKey(card, state.get(card.id))
    return !progress || stage === progress
  })
  visible.sort((a, b) => {
    if (order === 'title') return a.title.localeCompare(b.title, 'zh-CN')
    if (order === 'created') return b.createdAt.localeCompare(a.createdAt)
    if (order === 'wrong') {
      const difference = (state.get(b.id)?.activeWrongCount ?? 0) - (state.get(a.id)?.activeWrongCount ?? 0)
      if (difference) return difference
    }
    return b.updatedAt.localeCompare(a.updatedAt)
  })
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
      <label className="wiki-query"><Icon name="search"/>
        <input type="search" aria-label="在知识库中查找" placeholder={todos ? '搜索待学卡片' : '搜索知识卡'} value={query}
          onChange={e => change('q', e.target.value)}/>
      </label>
    </MeadowHero>
    <section className="meadow-wrap wiki-shelf">
      <div className="wiki-toolbar">
        <LibraryTabs active={todos ? '待学' : '全部知识卡'}/>
        <div className="wiki-result-bar" data-many={(topics.data?.length ?? 0) > 3 || topics.data?.some(item => item.title.length > 5)}>
          <div className="wiki-topic-strip" role="group" aria-label="按主题浏览">
            <button aria-pressed={!topic && !uncategorized} onClick={() => change('topic', '')}>
              全部 <small>{ready ? collection.length : '…'}</small>
            </button>
            {topics.data?.map(t => <button key={t.id} title={t.title} aria-pressed={topic?.id === t.id}
              onClick={() => change('topic', t.id)}>{t.title}</button>)}
            <button aria-pressed={uncategorized} onClick={() => change('topic', 'none')}>未分类</button>
          </div>
          <MeadowSelect className="wiki-topic-picker" aria-label="主题" value={params.get('topic') ?? ''} onChange={e => change('topic', e.target.value)}>
            <option value="">全部 · {ready ? collection.length : '…'}</option>
            <option value="none">未分类</option>
            {topics.data?.map(t => <option key={t.id} value={t.id}>
              {t.parentTopicId && topicNames.get(t.parentTopicId) ? topicNames.get(t.parentTopicId) + ' / ' : ''}{t.title} · {t.cardCount}
            </option>)}
          </MeadowSelect>
          <button className="wiki-more" aria-label="筛选" title="筛选及管理主题" aria-controls="wiki-filters"
            aria-expanded={more} data-filtered={!!(kind || progress || period)} onClick={() => setMore(!more)}>
            <ShelfIcon name="filter"/><span>{more ? '收起' : '筛选'}</span>
          </button>
          <MeadowSelect className="wiki-order" aria-label="排序" value={order} onChange={e => change('sort', e.target.value)}>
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
        <button onClick={() => setEditor(editor ? undefined : topic ? 'edit' : 'create')}>
          {editor ? '取消' : topic ? '编辑主题' : '＋ 新建主题'}
        </button>
        {topic && !editor && <button onClick={() => setEditor('create')}>＋ 新建</button>}
        <button onClick={refresh}>刷新</button>
        <Link to="/map"><Icon name="map"/>知识地图</Link>
        <Link to="/sources"><Icon name="plus"/>收集来源</Link>
      </div>
      {topic?.guideMarkdown && <details className="wiki-guide"><summary>{topic.title} · 主题导读</summary>
        <MarkdownPreview api={api} token={token} markdown={topic.guideMarkdown}/></details>}
      {editor && topics.data && <TopicEditor api={api} token={token} key={editor} topics={topics.data}
        topic={editor === 'edit' ? topic : undefined} done={(updated) => {
          refresh()
          change('topic', updated?.id ?? '')
        }}/>}
      {(filtered || todos) && <div className="wiki-count" aria-live="polite">
        <span>{topic ? topic.title + ' · ' : uncategorized ? '未分类 · ' : ''}{ready ? `共 ${visible.length} 张` : '读取中'}
          {todos && ' · 未练过或有错题'}</span>
        {filtered && <button onClick={clear}>清除筛选</button>}
      </div>}
      {!ready ? <ReadingStatus state={!topics.data ? topics : !cards.data ? cards : stats}/> : visible.length ? <>
        <div className={`wiki-tiles ${list ? 'is-list' : ''}`}>
          {visible.slice(start, start + pageSize).map(card => <ShelfCard key={card.id} card={card}
            topicNames={topicNames} progress={state.get(card.id)} preview={() => setPreview(card)}/>)}
        </div>
        <Pages current={page} total={total} jump={(n) => {
          change('page', String(n))
          window.scrollTo(0, 0)
        }}/>
      </> : <section className="glass wiki-welcome">
        <img src="/brand/avatar.svg" width="68" height="68" alt="知枝"/>
        <h2>{filtered ? '没有匹配的知识卡' : todos ? '待学清单已完成' : '从第一张知识卡开始'}</h2>
        <p>{filtered ? '换个主题或放宽筛选条件，再看看其他卡片。' : todos
          ? '未练习和仍有错题的知识卡会出现在这里。' : '把一段材料发给知枝，读完导读后，挑选值得留下的观点。'}</p>
        {filtered ? <button className="btn dark" onClick={clear}>查看全部</button>
          : <Link className="btn dark" to={todos ? '/wiki' : '/chat'}>{todos ? '返回知识卡' : '去对话'} →</Link>}
      </section>}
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
      {tab === 'history' ? <section className="glass stack search-panel wiki-report">
        {history.data ? <PracticeHistory api={api} token={token} cards={history.data}/> : <ReadingStatus state={history}/>}
      </section> : <Organize api={api} token={token}/>}
    </div>
  </>
}

export function WikiPage({ api, session }: WikiProps) {
  return session ? <Library api={api} token={session.accessToken} key={session.user.userId}/> : <LoginPrompt/>
}
