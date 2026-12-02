import { invoke } from '@tauri-apps/api/core'

const chunkBytes = 64 * 1024
const batchLimit = 8
export const acceptedFiles = '.txt,.md,.png,.jpg,.jpeg,.webp'

export interface InboxItem {
  readonly id: number
  readonly title: string
  readonly kind: 'text' | 'txt' | 'md' | 'png' | 'jpg' | 'webp'
  readonly createdAt: number
  readonly sizeBytes: number
}

export function isText(item: InboxItem): boolean {
  return item.kind === 'text' || item.kind === 'txt' || item.kind === 'md'
}

const messages: Readonly<Record<string, string>> = {
  inbox_invalid_utf8: '文件不是 UTF-8。请转换编码后再导入。',
  inbox_binary_text: '不支持含二进制控制字符的文字。',
  inbox_unsupported_extension: '只接受 .txt、.md、PNG、JPEG 或 WebP 文件。',
  inbox_invalid_image: '文件内容不是与后缀匹配的 PNG、JPEG 或 WebP 图片。',
  inbox_empty_text: '没有可收集的内容。',
  inbox_not_text: '这条资料不是文本，可导出原文件。',
  inbox_invalid_title: '标题不能留空或包含控制字符，最多 256 个字符。',
  inbox_quota_exceeded: '资料超过收件箱的剩余空间（总容量 100 MiB）。请先导出并删除旧资料。',
  inbox_busy: '正在保存另一条资料，请稍后再试。',
  inbox_invalid_transfer: '资料传输中断，请先在收件箱确认是否已保存。',
  inbox_clock: '无法读取本机时间。请核对系统时钟。',
  inbox_storage: '无法读写收件箱。请检查本机磁盘后重试。',
  inbox_not_found: '这条资料已不存在。',
  inbox_export_failed: '导出失败。请选择可写的目录后重试。',
  inbox_export_exists: '不会覆盖已有文件。请换一个文件名。',
  inbox_export_partial: '导出中断。请检查目标目录是否留下了不完整的文件。',
}

export function errorMessage(error: unknown): string {
  const key = typeof error === 'string' ? error : error instanceof Error ? error.message : ''
  if (Object.hasOwn(messages, key)) return messages[key] ?? '操作未完成，请重试。'
  return typeof error === 'string' ? error : '操作未完成，请重试。'
}

let saving = false

async function save(contents: Blob, filename: string | null, edit?: { readonly id: number; readonly title: string }): Promise<InboxItem> {
  if (saving) throw new Error('inbox_busy')
  saving = true
  let id: number | undefined
  try {
    id = await invoke<number>('begin_capture', { input: { filename, size: contents.size, edit: edit ?? null } })
    for (let offset = 0; offset < contents.size; offset += chunkBytes) {
      const bytes = await contents.slice(offset, offset + chunkBytes).arrayBuffer()
      await invoke('capture_chunk', bytes, { headers: {
        'x-zhizhi-transfer': String(id),
        'x-zhizhi-offset': String(offset),
      } })
    }
    return await invoke<InboxItem>('finish_capture', { id })
  } catch (error) {
    if (id !== undefined) await invoke('abort_capture', { id }).catch(() => {
      // The next import in this window or app exit releases the file if IPC is unavailable.
    })
    throw error
  } finally {
    saving = false
  }
}

export function collectText(text: string): Promise<InboxItem> {
  return save(new Blob([text]), null)
}

export function saveTextEdit(id: number, title: string, text: string): Promise<InboxItem> {
  return save(new Blob([text]), null, { id, title })
}

export async function readInboxText(item: InboxItem, full = false): Promise<string> {
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
  const limit = full ? item.sizeBytes : Math.min(chunkBytes, item.sizeBytes)
  const parts: string[] = []
  for (let offset = 0; offset < limit;) {
    const result = await invoke<ArrayBuffer | number[]>('read_inbox_chunk', { id: item.id, offset })
    const bytes = result instanceof ArrayBuffer ? new Uint8Array(result) : Uint8Array.from(result)
    if (!bytes.length || bytes.length > Math.min(chunkBytes, limit - offset)) throw new Error('inbox_invalid_transfer')
    parts.push(decoder.decode(bytes, { stream: true }))
    offset += bytes.length
  }
  if (limit === item.sizeBytes) parts.push(decoder.decode())
  return parts.join('')
}

export function hasMoreText(item: InboxItem): boolean {
  return isText(item) && item.sizeBytes > chunkBytes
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
    try {
      await save(file, file.name)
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
