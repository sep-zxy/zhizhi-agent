import { MeadowFace } from '../../Meadow.tsx'
import { useState, type ReactElement } from 'react'
import { Link } from 'react-router'
import type { ClientJobItem } from '@zhizhi/client-core'
import { Dialog, Feedback, Icon, StatusTag, TextButton, type TagStatus } from '../ui/index.tsx'
import '../../source-workspace.css'

const jobLabels: ReadonlyMap<string, string> = new Map([
  ['ingest_sub_loop', '来源整理'],
  ['card_auto_quiz', '生成练习题'],
  ['card_diff_quiz', '更新练习题'],
  ['card_auto_summary', '整理知识卡摘要'],
  ['card_auto_link', '关联知识卡'],
  ['wiki_topics', '整理知识卡主题'],
])

const skipReasons = new Map([
  ['auto_quiz_disabled', '已关闭自动出题'],
  ['card_not_found', '知识卡已不存在'],
  ['version_not_found', '未找到该版本的正文'],
  ['already_covered', '已有练习覆盖了这些知识点'],
  ['auto_cap_reached', '已达到自动出题上限'],
  ['formatting_only', '仅调整了排版，无需补题'],
  ['model_unavailable', '出题模型不可用，未生成新题'],
  ['invalid_model_output', '出题结果格式有误，未保存新题'],
])

const statuses: Record<string, { readonly label: string; readonly tone: TagStatus }> = {
  queued: { label: '排队中', tone: 'neutral' },
  pending: { label: '排队中', tone: 'neutral' },
  running: { label: '处理中', tone: 'learning' },
  succeeded: { label: '已就绪', tone: 'review' },
  skipped: { label: '已跳过', tone: 'neutral' },
  failed: { label: '失败', tone: 'error' },
  cancelled: { label: '已取消', tone: 'neutral' },
}

export function isActiveJob(status: string): boolean {
  return status === 'queued' || status === 'pending' || status === 'running'
}

function jobPriority(job: ClientJobItem): number {
  return isActiveJob(job.status) ? 0 : job.status === 'failed' ? 1 : 2
}

export function jobTitle(job: ClientJobItem): string {
  if (job.result?.title) return job.result.title
  const input = job.payload['input']
  if (input !== null && typeof input === 'object' && 'titleHint' in input && typeof input.titleHint === 'string') {
    return input.titleHint
  }
  switch (job.payload['pluginId']) {
    case 'bilibili': return 'B 站视频'
    case 'douyin': return '抖音分享'
    case 'document': return '本地文档'
    case 'pasted-text': return '文字摘录'
    case 'web-article': return '网页文章'
    default: return jobLabels.get(job.jobType) ?? '后台任务'
  }
}

export function JobStatus({ status }: { readonly status: string }): ReactElement {
  const info = Object.hasOwn(statuses, status) ? statuses[status] : undefined
  return <StatusTag status={info?.tone ?? 'neutral'}>{info?.label ?? status}</StatusTag>
}

export function JobProgress({ job }: { readonly job: ClientJobItem }): ReactElement {
  return <div className="row-between source-progress">
    <progress className="zz-progress" max={100} value={job.progress} aria-label="任务进度" />
    <small className="zz-muted">{job.progress}%</small>
  </div>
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

  const [filter, setFilter] = useState('全部')
  const groups = [
    { label: '全部', rows: jobs },
    { label: '进行中', rows: jobs.filter(job => isActiveJob(job.status)) },
    { label: '失败', rows: jobs.filter(job => job.status === 'failed') },
    { label: '已结束', rows: jobs.filter(job => job.status === 'succeeded' || job.status === 'cancelled' || job.status === 'skipped') },
  ]
  const visible = groups.find(group => group.label === filter)?.rows ?? jobs

  async function perform(job: ClientJobItem, operation: 'retry' | 'cancel'): Promise<void> {
    setBusy(job.id)
    try {
      await onAction(job, operation)
    } finally {
      setBusy(null)
    }
  }

  return <Dialog open onClose={onClose} title="后台任务" drawer={jobs.length > 0}>
    <div className="zz-stack task-center">
      {error && <Feedback tone="error" title="任务请求失败">{error}</Feedback>}
      {!signedIn && <Link className="task-empty" to="/settings"><MeadowFace/>登录查看任务 →</Link>}
      {signedIn && jobs.length === 0 && !error && <div role="status" className="task-empty"><MeadowFace/>{loading ? '正在读取后台任务…' : '暂无后台任务'}</div>}
      {signedIn && jobs.length > 0 && <nav className="task-tabs" aria-label="任务状态">
        {groups.map(group => <button key={group.label} aria-pressed={group.label === filter}
          onClick={() => setFilter(group.label)}>{group.label} <span>{group.rows.length}</span></button>)}
      </nav>}
      {jobs.length > 0 && !visible.length && <p role="status">没有符合条件的任务</p>}
      <ul className="zz-list source-task-list">
        {visible.slice().reverse().sort((a, b) => jobPriority(a) - jobPriority(b)).map(job => <li key={job.id} className="zz-unit zz-stack">
          <div className="zz-row zz-spread">
            <span className="zz-row"><Icon name={job.jobType === 'ingest_sub_loop' ? 'sources' : 'wiki'} /><strong>{jobTitle(job)}</strong></span>
            <JobStatus status={job.result?.skippedReason ? 'skipped' : job.status} />
          </div>
          {isActiveJob(job.status) && <JobProgress job={job} />}
          {job.result?.skippedReason && <p className="small muted">{skipReasons.get(job.result.skippedReason) ?? '本次无需处理'}</p>}
          {job.result?.warnings?.map(warning => <p key={warning} className="small muted">{warning}</p>)}
          {job.errorText && <p className="zz-field-error zz-small">{job.errorText}</p>}
          {job.jobType === 'wiki_topics' ? <Link className="zz-inline-link"
            to="/wiki?tab=organize">查看主题整理</Link> : <div className="zz-row">
            {job.status === 'succeeded' && job.result?.sourceId && <Link className="zz-inline-link"
              to={`/sources?source=${encodeURIComponent(job.result.sourceId)}`}>打开整理结果</Link>}
            {(job.status === 'failed' || job.status === 'cancelled') && <TextButton disabled={busy !== null} onClick={() => void perform(job, 'retry')}>{busy === job.id ? '处理中…' : '重试'}</TextButton>}
            {isActiveJob(job.status) && <TextButton disabled={busy !== null} onClick={() => void perform(job, 'cancel')}>{busy === job.id ? '处理中…' : '取消任务'}</TextButton>}
          </div>}
        </li>)}
      </ul>
    </div>
  </Dialog>
}
