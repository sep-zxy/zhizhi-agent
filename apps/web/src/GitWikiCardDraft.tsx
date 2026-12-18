import { useId, useState, type ReactElement } from 'react'
import type { ClientSourceItem } from '@zhizhi/client-core'
import type { WikiCardDetail } from '@zhizhi/contracts'

export type GitWikiSaveState =
  | { readonly status: 'saving' }
  | { readonly status: 'saved'; readonly cardId: WikiCardDetail['id']; readonly title: string }
  | { readonly status: 'error'; readonly message: string }

interface GitWikiCardDraftProps {
  readonly source: ClientSourceItem
  readonly saveState: GitWikiSaveState | undefined
  readonly onSave: (title: string, bodyMarkdown: string) => Promise<void>
  readonly renderPreview: (markdown: string) => ReactElement
}

const FIELD = 'w-full rounded-lg border border-[#b4c2b2] bg-white px-3 py-2 font-normal '
  + 'focus-visible:outline-2 focus-visible:outline-[#1f5e47] disabled:opacity-60'

export function GitWikiCardDraft({ source, saveState, onSave, renderPreview }: GitWikiCardDraftProps): ReactElement {
  const [title, setTitle] = useState(source.title)
  const [bodyMarkdown, setBodyMarkdown] = useState(source.standardMarkdown)
  const [showPreview, setShowPreview] = useState(false)
  const id = useId()
  const saving = saveState?.status === 'saving'
  const isGit = source.sourceType === 'git_summary'

  return (
    <section className="mt-3 rounded-lg border border-[#b8d4c4] bg-[#f4faf6] p-3" aria-labelledby={`${id}-title`}>
      <h3 id={`${id}-title`} className="text-sm font-extrabold text-[#14362a]">
        {isGit ? 'Git 知识卡草稿' : '本地资料知识卡草稿'}
      </h3>
      {saveState?.status === 'saved' ? (
        <p role="status" className="mt-2 break-words text-sm font-semibold text-[#1f5e47]">
          已保存「{saveState.title}」 · 卡 ID：<code>{saveState.cardId}</code>
        </p>
      ) : (
        <>
          <p className="mt-1 text-xs text-[#495b53]">
            {isGit
              ? '确认草稿后再保存；新卡会引用此 Git 来源，原摘要不会被修改。'
              : '确认草稿后再保存；新卡会引用此本地来源，原资料不会被修改。'}
          </p>
          <form
            className="mt-3 space-y-2.5"
            onSubmit={(event) => {
              event.preventDefault()
              if (saving || !title.trim() || !bodyMarkdown.trim()) return
              void onSave(title, bodyMarkdown)
            }}
          >
            <label className="grid gap-1 text-sm font-bold text-[#14362a]">
              标题
              <input className={FIELD} value={title} onChange={event => setTitle(event.target.value)} required disabled={saving} />
            </label>
            <label className="grid gap-1 text-sm font-bold text-[#14362a]">
              Markdown 正文
              <textarea
                className={`${FIELD} resize-y font-mono text-sm`}
                rows={8}
                value={bodyMarkdown}
                onChange={event => setBodyMarkdown(event.target.value)}
                required
                disabled={saving}
              />
            </label>
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                aria-expanded={showPreview}
                aria-controls={`${id}-preview`}
                className="rounded-lg border border-[#b4c2b2] bg-white px-3 py-2 text-xs font-bold text-[#1f5e47] hover:bg-[#e4f0ea]
                  focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#1f5e47]"
                onClick={() => setShowPreview(!showPreview)}
              >
                {showPreview ? '收起草稿预览' : '预览草稿 Markdown'}
              </button>
              <button
                type="submit"
                className="rounded-lg bg-[#1f5e47] px-3.5 py-2 text-sm font-bold text-white hover:bg-[#14362a]
                  focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#1f5e47] disabled:opacity-60"
                disabled={saving || !title.trim() || !bodyMarkdown.trim()}
              >
                {saving ? '保存中…' : '保存为知识卡'}
              </button>
            </div>
            <div id={`${id}-preview`} hidden={!showPreview} className="rounded-lg border border-[#d4dcd0] bg-white p-3">
              {showPreview ? renderPreview(bodyMarkdown) : null}
            </div>
            {saving ? <p role="status" className="sr-only">正在保存知识卡</p> : null}
            {saveState?.status === 'error' ? <p role="alert" className="text-xs font-semibold text-[#9f2d2d]">{saveState.message}</p> : null}
          </form>
        </>
      )}
    </section>
  )
}
