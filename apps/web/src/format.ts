const dateFormat = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'short' })

export function formatDate(value: string | undefined): string {
  if (!value) return ''
  const date = new Date(value)
  return Number.isNaN(date.valueOf()) ? '' : dateFormat.format(date)
}

export function errorMessage(error: unknown, fallback = '请求失败，请稍后重试'): string {
  return error instanceof Error ? error.message : fallback
}
