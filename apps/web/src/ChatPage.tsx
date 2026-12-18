import { useEffect, useRef, useState } from 'react'
import { collectPinnedSlotIds, previewActiveToolNames } from '@zhizhi/client-core'
import { useWorkspaceStore } from './store.ts'

const quizLabels = { mcq: '选择题', tf: '判断题', blank: '填空题', qa: '问答题' } as const

export function ChatPage({ compact = false }: { compact?: boolean }) {
  const {
    slots, switches, messages, drawerOpen, togglePin, toggleSkillGenCard, toggleQuizTool, appendMessage, setDrawerOpen,
  } = useWorkspaceStore()
  const [draft, setDraft] = useState('')
  const feed = useRef<HTMLDivElement>(null)
  const tools = previewActiveToolNames(switches)
  useEffect(() => {
    if (feed.current) feed.current.scrollTop = feed.current.scrollHeight
  }, [messages.length])

  function send() {
    const text = draft.trim()
    if (!text) return
    const pinned = collectPinnedSlotIds(slots)
    appendMessage({ id: `u_${Date.now()}`, role: 'user', content: text })
    appendMessage({
      id: `a_${Date.now() + 1}`, role: 'assistant',
      content: `（本地回显）已收到：“${text}”。本轮工具：${tools.join('、')}。已保护钉住槽位：${pinned.join('、') || '无'}。`,
    })
    setDraft('')
  }

  return <div className={compact ? 'chat-workspace compact-chat' : 'chat-workspace'}>
    <section className={`glass stack chat-slots ${drawerOpen ? 'is-open' : ''}`} id="chat-cards">
      <div className="row-between"><h2>画布卡片</h2><button className="btn compact drawer-toggle" onClick={() => setDrawerOpen(false)}>收起</button></div>
      <div className="chat-slot-list chat-scroll-area">
        {slots.map(slot => <article className="unit" key={slot.slotId}>
          <div className="row-between"><h3>{slot.title}</h3><button className="filter" aria-pressed={slot.isPinned}
            onClick={() => togglePin(slot.slotId)}>{slot.isPinned ? '已钉住' : '钉住'}</button></div>
          {typeof slot.payload['summary'] === 'string' && <p className="small muted">{slot.payload['summary']}</p>}
          {typeof slot.payload['stem'] === 'string' && <p className="small">{slot.payload['stem']}</p>}
          <details className="small"><summary>卡片内容</summary><pre>{JSON.stringify(slot.payload, null, 2)}</pre></details>
        </article>)}
      </div>
    </section>
    <section className="glass stack conversation">
      <div className="row-between"><h2>知枝 AI 助手</h2><button className="btn compact drawer-toggle" aria-controls="chat-cards"
        aria-expanded={drawerOpen} onClick={() => setDrawerOpen(!drawerOpen)}>画布卡片 ({slots.length})</button></div>
      <div ref={feed} className="chat-feed chat-scroll-area" role="log" aria-label="对话记录">{messages.map(message => (
        <div key={message.id} className={`chat-turn ${message.role}`}>
          {message.role === 'assistant' && <img src="/brand/avatar.svg" width="32" height="32" alt="知枝助手"/>}
          <div className="message">{message.content}</div>
        </div>
      ))}</div>
      <details className="chat-tools chat-scroll-area"><summary>技能与题型</summary>
        <div className="wrap">
          <button className="filter" aria-pressed={switches.skillGenCard} onClick={toggleSkillGenCard}>生成知识卡</button>
          {(Object.keys(quizLabels) as (keyof typeof quizLabels)[]).map(key =>
            <button className="filter" key={key} aria-pressed={switches.quizTools[key]} onClick={() => toggleQuizTool(key)}>{quizLabels[key]}</button>,
          )}
        </div>
        <p className="caption muted">当前工具 · {tools.join('、')}</p>
      </details>
      <form className="composer" onSubmit={(event) => {
        event.preventDefault()
        send()
      }}>
        <input value={draft} aria-label="输入问题" onChange={e => setDraft(e.target.value)} placeholder="输入问题，或让我出一道选择题…"/>
        <button className="btn dark" disabled={!draft.trim()}>发送</button>
      </form>
    </section>
  </div>
}
