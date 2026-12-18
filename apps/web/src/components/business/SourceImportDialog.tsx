import { useState, type ReactElement } from 'react'
import { classifySource, type IngestSourceResponse, type ZhizhiApiClient } from '@zhizhi/client-core'
import { MaxSourceUploadBytes, SourceDispositionSchema, type SourceDisposition } from '@zhizhi/contracts'
import { Dialog, Feedback, Icon, PillButton, SegmentTab, TextField } from '../ui/index.tsx'
import { MeadowSelect } from '../../MeadowSelect.tsx'
import { localDemo } from '../../environment.ts'
import { errorMessage } from '../../format.ts'

export function DispositionField({ value, onChange, disabled = false, editing = false }: {
  readonly value: SourceDisposition
  readonly onChange: (value: SourceDisposition) => void
  readonly disabled?: boolean
  readonly editing?: boolean
}): ReactElement {
  return <div className="zz-field">资料去向
    <MeadowSelect aria-label="资料去向" className="zz-field-control" value={value} disabled={disabled}
      onChange={event => onChange(SourceDispositionSchema.parse(event.target.value))}>
      <option value="wiki_card">{editing ? '知识卡素材' : '生成导读与候选卡'}</option>
      <option value="archive_only">仅归档</option>
      <option value="todo_queue">加入待学</option>
    </MeadowSelect>
  </div>
}

export function SourceImportDialog({ api, token, onClose, onImported, initialText = '', initialMode = 'link' }: {
  readonly initialText?: string
  readonly initialMode?: 'link' | 'file' | 'text'
  readonly api: ZhizhiApiClient
  readonly token: string
  readonly onClose: () => void
  readonly onImported: (response: IngestSourceResponse) => void
}): ReactElement {
  const [mode, setMode] = useState<'link' | 'file' | 'text'>(localDemo ? 'text' : initialMode)
  const [rawText, setRawText] = useState(initialText)
  const [titleHint, setTitleHint] = useState('')
  const [maxKeyframes, setMaxKeyframes] = useState('8')
  const [disposition, setDisposition] = useState<SourceDisposition>('wiki_card')
  const [splitCards, setSplitCards] = useState(false)
  const [file, setFile] = useState<File | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const material = mode === 'text' ? { rawText: rawText.trim(), sourceType: 'chat_excerpt' as const } : classifySource(rawText)

  const ready = mode === 'file' ? Boolean(file) : Boolean(rawText.trim())
  const recognized = material.sourceType === 'video_note' ? '视频与图文' : material.sourceType === 'web_article' ? '公开网页' : '文字摘录'

  function chooseFile(next: File | undefined): void {
    setFile(null)
    if (!next) return
    if (!next.size) {
      setError('文档为空，请重新选择。')
      return
    }
    if (!/\.(md|txt|pdf|docx)$/i.test(next.name)) {
      setError('请选择 Markdown、TXT、PDF 或 DOCX 文档。')
      return
    }
    if (next.size > MaxSourceUploadBytes) {
      setError('文档大小需在 20 MB 以内。')
      return
    }
    setFile(next)
    setError(null)
  }

  async function submit(): Promise<void> {
    if (busy) return
    setError(null)
    if (mode !== 'file' && !rawText.trim()) {
      setError('请粘贴链接、分享口令或正文。')
      return
    }
    if (mode === 'file' && !file) {
      setError('请先选择文档。')
      return
    }
    setBusy(true)
    try {
      const common = { disposition, splitCards: disposition === 'wiki_card' && splitCards, ...(titleHint.trim() ? { titleHint: titleHint.trim() } : {}) }
      const response = mode === 'file' && file
        ? await api.uploadSourceFile(token, { ...common, file, fileName: file.name })
        : await api.ingestSource(token, {
          ...common,
          ...material,
          ...(material.sourceType === 'video_note' ? { maxKeyframes: Number(maxKeyframes) } : {}),
        })
      onImported(response)
      onClose()
    } catch (reason) {
      setError(errorMessage(reason))
    } finally {
      setBusy(false)
    }
  }

  const form = <form className="zz-stack source-import-form" onSubmit={(event) => {
    event.preventDefault()
    void submit()
  }}>
    {error && <Feedback tone="error">{error}</Feedback>}
    {mode !== 'file' ? <label className="zz-field">
      <span className="source-import-caption">
        {localDemo ? '粘贴正文 · 演示仅收纯文字' : mode === 'text' ? '文章、笔记或对话' : '视频分享口令或网页链接'}
        {ready && <span role="status">{mode === 'text' ? `${rawText.length} 字` : recognized}</span>}
      </span>
      <textarea className="zz-field-control" value={rawText} onChange={event => setRawText(event.target.value)}
        required maxLength={100_000} disabled={busy} rows={4}
        placeholder={mode === 'text' ? '直接粘贴原文，文中的链接不会被单独抓取' : '粘贴 B 站、抖音或公开网页链接…'} />
    </label>
      : <div className="zz-dropzone zz-stack" onDragOver={(event) => { event.preventDefault() }} onDrop={(event) => {
        event.preventDefault()
        if (busy) return
        if (event.dataTransfer.files.length > 1) {
          setFile(null)
          setError('请一次拖入一份文档。')
          return
        }
        chooseFile(event.dataTransfer.files[0])
      }}>
        <label className="zz-field">
          <Icon name="file" />
          {file ? '重新选择文档' : '点选或拖入文档'}
          <input type="file" accept=".md,.txt,.pdf,.docx" disabled={busy}
            onChange={event => chooseFile(event.target.files?.[0])} />
        </label>
        <p className="zz-small">{file ? `${file.name} · ${(file.size / 1024 / 1024).toFixed(2)} MB` : '支持 MD、TXT、PDF、DOCX，最大 20 MB。'}</p>
      </div>}
    <DispositionField value={disposition} onChange={setDisposition} disabled={busy} />
    <details className="source-extra">
      <summary>更多选项</summary>
      <div className="zz-stack">
        <TextField label="标题提示（可选）" value={titleHint} maxLength={200} disabled={busy}
          onChange={event => setTitleHint(event.target.value)} />
        {mode !== 'file' && material.sourceType === 'video_note' &&
          <TextField label="最大截帧数" type="number" min={1} max={8} step={1} required value={maxKeyframes}
            disabled={busy} onChange={event => setMaxKeyframes(event.target.value)} />}
        {disposition === 'wiki_card' && <label className="zz-check zz-small">
          <input type="checkbox" checked={splitCards} disabled={busy} onChange={event => setSplitCards(event.target.checked)} />
          按知识点拆分多张候选卡
        </label>}
      </div>
    </details>
    <PillButton type="submit" disabled={!ready} variant="accent" loadingLabel={busy ? '提交中…' : undefined}>
      {disposition === 'wiki_card' ? '开始整理' : disposition === 'archive_only' ? '归档资料' : '加入待学'}<Icon name="arrow" />
    </PillButton>
  </form>

  return <Dialog open onClose={() => { if (!busy) onClose() }} title="导入资料">
    {localDemo ? form : <SegmentTab label="导入方式" active={mode} onChange={(next) => {
      if (busy) return
      setError(null)
      setMode(next)
    }}
    items={[{ id: 'link', label: '链接或口令' }, { id: 'text', label: '粘贴正文' }, { id: 'file', label: '上传文档' }]}>
      {form}
    </SegmentTab>}
  </Dialog>
}
