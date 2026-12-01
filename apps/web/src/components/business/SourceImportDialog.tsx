import { useState, type ReactElement } from 'react'
import type { IngestSourceResponse, ZhizhiApiClient } from '@zhizhi/client-core'
import { MaxSourceUploadBytes, SourceDispositionSchema, type SourceDisposition } from '@zhizhi/contracts'
import { Dialog, Feedback, PillButton, SegmentTab, TextField } from '../ui/index.tsx'
import { errorMessage } from '../../format.ts'

export function DispositionField({ value, onChange, disabled = false }: {
  readonly value: SourceDisposition
  readonly onChange: (value: SourceDisposition) => void
  readonly disabled?: boolean
}): ReactElement {
  return <label className="zz-field">资料去向
    <select className="zz-field-control" value={value} disabled={disabled}
      onChange={event => onChange(SourceDispositionSchema.parse(event.target.value))}>
      <option value="wiki_card">生成知识卡草稿</option>
      <option value="archive_only">仅归档</option>
      <option value="todo_queue">加入待学</option>
    </select>
  </label>
}

export function SourceImportDialog({ api, token, onClose, onImported }: {
  readonly api: ZhizhiApiClient
  readonly token: string
  readonly onClose: () => void
  readonly onImported: (response: IngestSourceResponse) => void
}): ReactElement {
  const [mode, setMode] = useState<'link' | 'file'>('link')
  const [rawText, setRawText] = useState('')
  const [titleHint, setTitleHint] = useState('')
  const [maxKeyframes, setMaxKeyframes] = useState('8')
  const [disposition, setDisposition] = useState<SourceDisposition>('wiki_card')
  const [splitCards, setSplitCards] = useState(false)
  const [file, setFile] = useState<File | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const isBilibili = /bilibili\.com|b23\.tv|\bBV[0-9a-z]{10}\b|\bav\d+\b/i.test(rawText)
  const isDouyin = /douyin\.com|iesdouyin\.com|抖音/.test(rawText)

  function chooseFile(next: File | undefined): void {
    if (!next) return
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
    setError(null)
    if (mode === 'file' && !file) {
      setError('请先选择文档。')
      return
    }
    setBusy(true)
    try {
      const common = { disposition, splitCards, ...(titleHint.trim() ? { titleHint: titleHint.trim() } : {}) }
      const response = mode === 'file' && file
        ? await api.uploadSourceFile(token, { ...common, file, fileName: file.name })
        : await api.ingestSource(token, {
          ...common,
          rawText: rawText.trim(),
          sourceType: 'video_note',
          maxKeyframes: Number(maxKeyframes),
          ...(isBilibili ? { pluginId: 'bilibili' } : isDouyin ? { pluginId: 'douyin' } : {}),
        })
      onImported(response)
      onClose()
    } catch (reason) {
      setError(errorMessage(reason))
    } finally {
      setBusy(false)
    }
  }

  return <Dialog open onClose={() => { if (!busy) onClose() }} title="导入资料">
    <SegmentTab label="导入方式" active={mode} onChange={(next) => { if (!busy) setMode(next) }}
      items={[{ id: 'link', label: '链接 / 口令' }, { id: 'file', label: '上传文档' }]}>
      <form className="zz-stack" onSubmit={(event) => { event.preventDefault(); void submit() }}>
        {error && <Feedback tone="error">{error}</Feedback>}
        {mode === 'link' ? <>
          <label className="zz-field">分享链接或口令
            <textarea className="zz-field-control" value={rawText} onChange={event => setRawText(event.target.value)}
              required maxLength={10_000} disabled={busy} placeholder="粘贴抖音分享口令、B 站 BV / av 编号、短链或图文链接" rows={4} />
          </label>
          <p className="zz-small zz-muted">{isBilibili ? '已识别 B 站来源' : isDouyin ? '已识别抖音来源' : '提交后自动识别来源'}</p>
          <TextField label="最大截帧数" type="number" min={1} max={8} step={1} required value={maxKeyframes}
            disabled={busy} onChange={event => setMaxKeyframes(event.target.value)} />
        </> : <div className="zz-dropzone zz-stack" onDragOver={(event) => { event.preventDefault() }} onDrop={(event) => {
          event.preventDefault()
          if (!busy) chooseFile(event.dataTransfer.files[0])
        }}>
          <label className="zz-field">拖拽文档到此处，或选择文件
            <input type="file" accept=".md,.txt,.pdf,.docx" disabled={busy}
              onChange={event => chooseFile(event.target.files?.[0])} />
          </label>
          <p className="zz-small">{file ? `${file.name} · ${(file.size / 1024 / 1024).toFixed(2)} MB` : '支持 MD、TXT、PDF、DOCX，最大 20 MB。'}</p>
        </div>}
        <TextField label="标题提示（可选）" value={titleHint} maxLength={200} disabled={busy}
          onChange={event => setTitleHint(event.target.value)} />
        <DispositionField value={disposition} onChange={setDisposition} disabled={busy} />
        {disposition === 'wiki_card' && <label className="zz-check zz-small">
          <input type="checkbox" checked={splitCards} disabled={busy} onChange={event => setSplitCards(event.target.checked)} />
          按知识点拆分多张候选卡
        </label>}
        <PillButton type="submit" loadingLabel={busy ? '提交中…' : undefined}>开始整理</PillButton>
      </form>
    </SegmentTab>
  </Dialog>
}
