import { useEffect, useState, type ReactElement } from 'react'
import { Link, useParams } from 'react-router'
import type { AuthSession, ZhizhiApiClient } from '@zhizhi/client-core'
import type { WikiCardDetail } from '@zhizhi/contracts'
import { MarkdownPreview } from '../components/business/MarkdownPreview.tsx'
import { Feedback, GlassPanel, TextButton } from '../components/ui/index.tsx'
import { errorMessage } from '../format.ts'

export function WikiCardPage({ api, session }: {
  readonly api: ZhizhiApiClient
  readonly session: AuthSession | null
}): ReactElement {
  const { id } = useParams<'id'>()
  const [loaded, setLoaded] = useState<WikiCardDetail | null>(null)
  const [failure, setFailure] = useState<{ readonly id: string; readonly message: string } | null>(null)
  const [refreshVersion, setRefreshVersion] = useState(0)
  const token = session?.accessToken
  const card = loaded?.id === id ? loaded : null
  const error = failure && failure.id === id ? failure.message : null
  const sourceId = card?.sourceRefs.find(reference => reference.sourceId)?.sourceId
  const sourcePath = sourceId ? `/sources?${new URLSearchParams({ source: sourceId })}` : '/sources'

  useEffect(() => {
    if (!token || !id) return
    let active = true
    void api.getWikiCard(token, id).then((result) => {
      if (active) {
        setLoaded(result)
        setFailure(null)
      }
    }).catch((reason: unknown) => {
      if (active) setFailure({ id, message: errorMessage(reason) })
    })
    return () => { active = false }
  }, [api, token, id, refreshVersion])

  return <div className="zz-page">
    <div className="zz-row"><Link className="zz-inline-link" to={sourcePath}>返回知识来源</Link></div>
    {!session && <Feedback>请先<Link className="zz-inline-link" to="/settings">登录账号</Link>查看这张知识卡。</Feedback>}
    {session && error && <Feedback tone="error" title="无法读取知识卡">
      <p>{error}</p><TextButton onClick={() => {
        setFailure(null)
        setRefreshVersion(value => value + 1)
      }}>重新读取</TextButton>
    </Feedback>}
    {session && !error && !card && <Feedback>正在读取已保存的知识卡…</Feedback>}
    {card && token && <>
      <div className="zz-hero"><h1>{card.title}</h1></div>
      <GlassPanel><MarkdownPreview markdown={card.bodyMarkdown} token={token} api={api} /></GlassPanel>
    </>}
  </div>
}
