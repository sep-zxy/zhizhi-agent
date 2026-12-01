import { useState, type ReactElement } from 'react'
import { collectPinnedSlotIds, previewActiveToolNames } from '@zhizhi/client-core'
import { useWorkspaceStore } from '../../store.ts'
import { GlassPanel, PillButton, StatusTag, TextField } from '../ui/index.tsx'

const quizLabels = { mcq: '选择题', tf: '判断题', blank: '填空题', qa: '问答题' } as const
const quizTypes = ['mcq', 'tf', 'blank', 'qa'] as const

export function ChatWorkbench({ showSlots = false }: { readonly showSlots?: boolean } = {}): ReactElement {
  const { slots, switches, messages, togglePin, toggleSkillGenCard, toggleQuizTool, appendMessage } = useWorkspaceStore()
  const [draft, setDraft] = useState('')
  const activeTools = previewActiveToolNames(switches)

  function send(): void {
    const text = draft.trim()
    if (!text) return
    const id = Date.now()
    appendMessage({ id: `u_${id}`, role: 'user', content: text })
    appendMessage({
      id: `a_${id}`,
      role: 'assistant',
      content: `本地演示已收到“${text}”。已启用工具：${activeTools.join(', ')}。已保护钉住槽位：${collectPinnedSlotIds(slots).join(', ') || '无'}。`,
    })
    setDraft('')
  }

  const chat = <div className="zz-stack zz-chat">
    <div className="zz-stack zz-chat-messages" role="log" aria-label="对话消息">
      {messages.map(message => <div key={message.id} className={`zz-unit ${message.role === 'user' ? 'zz-chat-user' : ''}`}>
        <small className="zz-muted">{message.role === 'user' ? '你' : 'AI 助手'}</small><p>{message.content}</p>
      </div>)}
    </div>
    <div className="zz-row" aria-label="技能与题型">
      <PillButton aria-pressed={switches.skillGenCard} variant={switches.skillGenCard ? 'accent' : 'ghost'} onClick={toggleSkillGenCard}>生成知识卡</PillButton>
      {quizTypes.map(key => <PillButton key={key} aria-pressed={switches.quizTools[key]} variant={switches.quizTools[key] ? 'accent' : 'ghost'} onClick={() => toggleQuizTool(key)}>{quizLabels[key]}</PillButton>)}
    </div>
    <form className="zz-stack" onSubmit={(event) => { event.preventDefault(); send() }}>
      <TextField label="输入问题" value={draft} onChange={event => setDraft(event.target.value)} required />
      <div><PillButton type="submit">发送</PillButton></div>
    </form>
  </div>

  if (!showSlots) return chat
  return <div className="zz-panes">
    <GlassPanel className="zz-stack">
      <h2>页内卡片</h2>
      {slots.map(slot => <article key={slot.slotId} className="zz-unit zz-stack">
        <div className="zz-row zz-spread"><h3>{slot.title}</h3><PillButton variant="ghost" aria-pressed={slot.isPinned} onClick={() => togglePin(slot.slotId)}>{slot.isPinned ? '已钉住' : '钉住'}</PillButton></div>
        <div><StatusTag status="neutral">{slot.cardType}</StatusTag></div>
        <pre className="zz-code">{JSON.stringify(slot.payload, null, 2)}</pre>
      </article>)}
    </GlassPanel>
    <GlassPanel className="zz-stack"><h2>AI 助手</h2>{chat}</GlassPanel>
  </div>
}
