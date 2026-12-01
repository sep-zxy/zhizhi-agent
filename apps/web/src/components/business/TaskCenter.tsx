import { useState, type ReactElement } from 'react'
import type { ClientJobItem } from '@zhizhi/client-core'
import { Dialog, Feedback, Icon, StatusTag, TextButton, type TagStatus } from '../ui/index.tsx'

const statuses: Record<string, { readonly label: string; readonly tone: TagStatus }> = {
  queued: { label: '排队中', tone: 'neutral' },
  pending: { label: '排队中', tone: 'neutral' },
  running: { label: '解析中', tone: 'learning' },
  succeeded: { label: '已就绪', tone: 'review' },
  failed: { label: '失败', tone: 'error' },
  cancelled: { label: '已取消', tone: 'neutral' },
}

export function isActiveJob(status: string): boolean {
  return status === 'queued' || status === 'pending' || status === 'running'
}

export function JobStatus({ status }: { readonly status: string }): ReactElement {
  const info = Object.hasOwn(statuses, status) ? statuses[status] : undefined
  return <StatusTag status={info?.tone ?? 'neutral'}>{info?.label ?? status}</StatusTag>
}

export function JobProgress({ job }: { readonly job: ClientJobItem }): ReactElement {
  return <>
    <progress className="zz-progress" max={100} value={job.progress} aria-label="任务进度" />
    <small className="zz-muted">{job.progress}%</small>
  </>
}

export function TaskCenter({ onClose, jobs, signedIn, onAction, error, loading }: {
  readonly onClose: () => void
  readonly jobs: readonly ClientJobItem[]
  readonly signedIn: boolean
  readonly loading: boolean
  readonly error: string | null
  readonly onAction: (job: ClientJobItem, operation: 'retry' | 'cancel') => Promise<void>
}): ReactElement {
  const [busy, setBusy] = useState<ClientJobItem['id'] | null>(null)

  async function perform(job: ClientJobItem, operation: 'retry' | 'cancel'): Promise<void> {
    setBusy(job.id)
    try {
      await onAction(job, operation)
    } finally {
      setBusy(null)
    }
  }

  return <Dialog open onClose={onClose} title="后台任务" drawer>
    <div className="zz-stack">
      {error && <Feedback tone="error" title="任务请求失败">{error}</Feedback>}
      {!signedIn && <Feedback>登录后可查看和管理当前账号的任务。</Feedback>}
      {signedIn && jobs.length === 0 && !error && <Feedback>{loading ? '正在读取后台任务…' : '暂无后台任务。'}</Feedback>}
      <ul className="zz-list">
        {jobs.map(job => <li key={job.id} className="zz-unit zz-stack">
          <div className="zz-row zz-spread">
            <span className="zz-row"><Icon name="sources" /><strong>{job.result?.wikiCardDraft?.title ?? (job.jobType === 'ingest_sub_loop' ? '来源整理' : job.jobType)}</strong></span>
            <JobStatus status={job.status} />
          </div>
          <JobProgress job={job} />
          {job.errorText && <p className="zz-field-error zz-small">{job.errorText}</p>}
          <div className="zz-row">
            {(job.status === 'failed' || job.status === 'cancelled') && <TextButton disabled={busy !== null} onClick={() => void perform(job, 'retry')}>{busy === job.id ? '处理中…' : '重试'}</TextButton>}
            {isActiveJob(job.status) && <TextButton disabled={busy !== null} onClick={() => void perform(job, 'cancel')}>{busy === job.id ? '处理中…' : '取消任务'}</TextButton>}
          </div>
        </li>)}
      </ul>
    </div>
  </Dialog>
}
