import { listen, type UnlistenFn } from '@tauri-apps/api/event'

export type UploadStatus = 'queued' | 'uploading' | 'saved' | 'failed' | 'unknown'

export interface UploadRecord {
  readonly itemId: number
  readonly title: string
  readonly kind: string
  readonly sizeBytes: number
  readonly status: UploadStatus
  readonly sourceId?: string
  readonly message?: string
  readonly updatedAt: number
}

const labels: Readonly<Record<UploadStatus, string>> = {
  queued: '等待上传',
  uploading: '正在上传并解析',
  saved: '已生成草稿',
  failed: '上传失败',
  unknown: '结果待核对',
}

export function uploadStatusLabel(status: UploadStatus): string {
  return labels[status]
}

export function mergeUploadRecord(
  records: readonly UploadRecord[],
  record: UploadRecord,
): UploadRecord[] {
  return [record, ...records.filter(item => item.itemId !== record.itemId)]
    .sort((left, right) => right.updatedAt - left.updatedAt)
}

export function uploadEventMessage(record: UploadRecord): string {
  switch (record.status) {
    case 'queued':
      return `等待上传「${record.title}」…`
    case 'uploading':
      return `正在上传并解析「${record.title}」…`
    case 'saved':
      return `已生成知枝草稿：${record.sourceId ?? '已保存'}`
    case 'failed':
    case 'unknown':
      return `「${record.title}」上传未完成：${record.message ?? '请查看上传队列。'}`
  }
}

export function listenUploadStatus(
  handler: (record: UploadRecord) => void,
  windowLabel?: string,
): Promise<UnlistenFn> {
  return listen<UploadRecord>('upload-status', ({ payload }) => handler(payload), windowLabel ? { target: windowLabel } : undefined)
}
