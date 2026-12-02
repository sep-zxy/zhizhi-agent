import { invoke } from '@tauri-apps/api/core'

const itemLimit = 256 * 1024
const batchLimit = 8

export interface InboxItem {
  readonly id: number
  readonly title: string
  readonly kind: 'text' | 'txt' | 'md'
  readonly createdAt: number
  readonly sizeBytes: number
}

export interface InboxEntry extends InboxItem {
  readonly text: string
}

const messages: Readonly<Record<string, string>> = {
  inbox_item_too_large: '每条资料最多 256 KiB。请拆分后重试。',
  inbox_invalid_utf8: '文件不是 UTF-8。请转换编码后再导入。',
  inbox_binary_text: '不支持含二进制控制字符的资料。',
  inbox_unsupported_extension: '只接受 .txt 或 .md 文件。',
  inbox_empty_text: '没有可收集的文字。',
  inbox_invalid_title: '标题不能留空或包含控制字符，最多 256 个字符。',
  inbox_quota_exceeded: '收件箱已达到 100 MiB 正文上限。请先导出或删除旧资料。',
  inbox_clock: '无法读取本机时间。请核对系统时钟。',
  inbox_storage: '无法读写收件箱。请检查本机磁盘后重试。',
  inbox_not_found: '这条资料已不存在。',
  inbox_export_failed: '导出失败。请选择可写的目录后重试。',
  inbox_export_exists: '不会覆盖已有文件。请换一个文件名。',
  inbox_export_partial: '导出中断。请检查目标目录是否留下了不完整的文件。',
}

export function errorMessage(error: unknown): string {
  if (typeof error === 'string') return messages[error] ?? error
  if (error instanceof Error) return messages[error.message] ?? '操作未完成，请重试。'
  return '操作未完成，请重试。'
}

function collect(bytes: Uint8Array, filename: string | null): Promise<InboxItem> {
  if (bytes.byteLength > itemLimit) throw new Error('inbox_item_too_large')
  return invoke<InboxItem>('capture', { input: { filename, bytes: Array.from(bytes) } })
}

export async function collectText(text: string): Promise<InboxItem> {
  if (text.length > itemLimit) throw new Error('inbox_item_too_large')
  return await collect(new TextEncoder().encode(text), null)
}

export interface CaptureResult {
  readonly message: string
  readonly skipped: number
}

export async function collectFiles(files: readonly File[]): Promise<CaptureResult> {
  if (files.length > batchLimit) return { message: '每次最多 8 个文件。请分批拖入。', skipped: files.length }
  let saved = 0
  const failures: string[] = []
  for (const file of files) {
    if (!/\.(txt|md)$/i.test(file.name) || file.size > itemLimit) {
      failures.push(`${file.name}：${errorMessage(file.size > itemLimit ? 'inbox_item_too_large' : 'inbox_unsupported_extension')}`)
      continue
    }
    try {
      await collect(new Uint8Array(await file.arrayBuffer()), file.name)
      saved += 1
    } catch (error) {
      failures.push(`${file.name}：${errorMessage(error)}`)
    }
  }
  const result = `已收集 ${saved} 项。`
  return {
    message: failures.length ? `${result} 未收集 ${failures.length} 项。${failures[0] ?? ''}` : result,
    skipped: failures.length,
  }
}

export async function collectDrop(data: DataTransfer): Promise<CaptureResult> {
  const files = Array.from(data.files)
  if (files.length) return await collectFiles(files)
  // Some applications provide a file URL alongside file data. Do not collect that as text.
  const text = !data.types.includes('Files') && data.types.includes('text/plain') ? data.getData('text/plain') : ''
  if (!text.trim()) return { message: '未收到可读文件或纯文本。请使用文件选择或粘贴。', skipped: 1 }
  const item = await collectText(text)
  return { message: `已收集「${item.title}」。`, skipped: 0 }
}
