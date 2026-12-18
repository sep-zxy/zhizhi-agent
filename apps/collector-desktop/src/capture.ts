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
  'Select a local repository root, linked worktree root, or bare repository.':
    '请选择本机 Git 仓库根目录、linked worktree 根目录或裸仓库。',
  'Could not read complete local history for the selected range.': '无法读取所选范围的完整本地提交历史。',
  'Could not resolve HEAD to an existing local commit.': '无法将 HEAD 解析为现有的本地提交。',
  'From must resolve unambiguously to a single existing commit.': '起始提交必须明确解析为唯一一个已存在的提交。',
  'To must resolve unambiguously to a single existing commit.': '结束提交必须明确解析为唯一一个已存在的提交。',
  'Select two different commits in the same repository.': '请选择同一仓库中的两个不同提交。',
  'From must be an ancestor of To in the available local history.': '起始提交必须是结束提交在本地历史中的祖先。',
  'Git collection was cancelled.': '已取消 Git 采集。',
  'Choose a trusted local Git executable.': '请选择可信的本机 Git 程序。',
  'Shallow history cannot establish a complete range; select a repository with complete local history.':
    '浅克隆历史无法确定完整范围，请选择具有完整本地历史的仓库。',
  'Could not read the selected commit messages.': '无法读取所选提交说明。',
  'Git returned incomplete commit messages.': 'Git 返回的提交说明不完整。',
  'Could not read a project brief file from local Git objects.': '无法从本地 Git 对象读取项目摘要文件。',
  'Git returned unexpected project tree metadata.': 'Git 返回了异常的项目树元数据。',
  'Could not read the target project tree from local Git objects.': '无法从本地 Git 对象读取终点项目树。',
  'Could not compare the selected commits using local Git objects.': '无法使用本地 Git 对象比较所选提交。',
  'The filtered diff is too large; choose a smaller range.': '过滤后的差异过大，请缩小提交范围。',
  'The changed files exceed the local text scan limit; choose a smaller range.':
    '变更文件超过本地文本扫描上限，请缩小提交范围。',
  'Could not inspect local diff blobs; all required objects must be present locally.':
    '无法检查本地差异对象；所需 Git 对象必须在本地完整存在。',
  'Git returned unexpected or incomplete diff paths.': 'Git 返回了异常或不完整的差异路径。',
  'Git returned unexpected diff metadata.': 'Git 返回了异常的差异元数据。',
  'A changed path is too long to preview safely.': '存在过长的变更路径，无法安全预览。',
  'Repository-local info/attributes can override committed attributes; use a repository without attribute overrides.':
    '仓库本地的 info/attributes 会覆盖已提交属性，请使用没有属性覆盖的仓库。',
  'No reviewable text changes remain after filtering.': '过滤后没有可审阅的文本变更。',
  'Choose a local Git executable that supports --attr-source and --no-lazy-fetch (Git 2.45 or later recommended).':
    '请选择支持 --attr-source 与 --no-lazy-fetch 的本机 Git（建议 2.45 或更新版本）。',
  'Git output exceeded the read limit; choose a smaller range.': 'Git 输出超过读取上限，请缩小提交范围。',
  'Git exceeded the time limit; choose a smaller range.': 'Git 读取超过时间限制，请缩小提交范围。',
  'Use a plain project alias of 1 to 120 characters, not a path, URL or credential.':
    '项目别名需为 1 到 120 个字符的纯文本，不能是路径、URL 或凭据。',
  'The filtered preview does not satisfy the shared payload contract.': '过滤后的预览不符合共享协议约定。',
  'Could not serialize the Git preview.': '无法序列化 Git 预览。',
  'The JSON preview exceeds the byte limit; choose a smaller range.': '预览 JSON 超过字节上限，请缩小提交范围。',
  'Git returned incomplete metadata.': 'Git 返回了不完整的元数据。',
  'Invalid local preview size': '本地预览超过 256 KiB 大小限制。',
  'Invalid local preview': '本地预览格式不符合契约，无法上传。',
  '本地预览超过 256 KiB，无法上传。': '本地预览超过 256 KiB，无法上传。',
  '本地预览格式不符合契约，无法上传。': '本地预览格式不符合契约，无法上传。',
}

const dynamicMessages: ReadonlyArray<readonly [RegExp, string]> = [
  [/^The range exceeds \d+ commits; choose a smaller range\.$/, '提交范围超过 60 条提交，请缩小提交范围。'],
]

export function errorMessage(error: unknown): string {
  const raw = typeof error === 'string' ? error : error instanceof Error ? error.message : ''
  if (Object.hasOwn(messages, raw)) return messages[raw] ?? '操作未完成，请重试。'
  for (const [pattern, message] of dynamicMessages) {
    if (pattern.test(raw)) return message
  }
  return typeof error === 'string' ? raw : '操作未完成，请重试。'
}

let saving = false

async function save(
  contents: Blob,
  filename: string | null,
  edit?: { readonly id: number; readonly title: string },
  title?: string | null,
): Promise<InboxItem> {
  if (saving) throw new Error('inbox_busy')
  saving = true
  let id: number | undefined
  try {
    id = await invoke<number>('begin_capture', {
      input: { filename, title: title ?? null, size: contents.size, edit: edit ?? null },
    })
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

function textTitle(text: string): string | null {
  for (const line of text.split(/\r?\n/)) {
    const clean = line
      .replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
    if (!clean) continue
    return Array.from(clean).slice(0, 60).join('').trim() || null
  }
  return null
}

export function collectText(text: string): Promise<InboxItem> {
  return save(new Blob([text]), null, undefined, textTitle(text))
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
