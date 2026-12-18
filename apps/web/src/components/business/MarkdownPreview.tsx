import { useEffect, useState, type ReactElement } from 'react'
import Markdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import type { ZhizhiApiClient } from '@zhizhi/client-core'

export function SourceImage({ api, token, src, alt }: {
  readonly api: ZhizhiApiClient
  readonly token: string
  readonly src: string
  readonly alt: string
}): ReactElement {
  const isAsset = src.startsWith('asset://')
  const [loaded, setLoaded] = useState<{ readonly src: string; readonly token: string; readonly url: string } | null>(null)
  const [failed, setFailed] = useState<string | null>(null)

  useEffect(() => {
    if (!isAsset) return
    let active = true
    let objectUrl: string | undefined
    void api.fetchAsset(token, src.slice('asset://'.length)).then((blob) => {
      if (!active) return
      objectUrl = URL.createObjectURL(blob)
      setLoaded({ src, token, url: objectUrl })
    }).catch(() => {
      if (active) setFailed(src)
    })
    return () => {
      active = false
      if (objectUrl) URL.revokeObjectURL(objectUrl)
    }
  }, [api, token, isAsset, src])

  const url = isAsset ? loaded?.src === src && loaded.token === token ? loaded.url : undefined : src
  if (failed === src) return <span className="zz-muted zz-small">无法加载图片：{alt}</span>
  return url
    ? <img src={url} alt={alt} loading="lazy" referrerPolicy="no-referrer" onError={() => setFailed(src)} />
    : <span className="zz-muted zz-small">正在读取图片…</span>
}

export function MarkdownPreview({ markdown, token, api, highlight }: {
  readonly highlight?: string | undefined
  readonly markdown: string
  readonly token: string
  readonly api: ZhizhiApiClient
}): ReactElement {
  return <div className="zz-markdown">
    <Markdown remarkPlugins={[remarkGfm]} urlTransform={(url, key) => {
      if (key === 'src' && url.startsWith('asset://')) return url
      if (/^https?:\/\//i.test(url) || (key === 'href' && /^(mailto:|\/(?!\/)|#)/i.test(url))) return url
      return ''
    }} components={{
      p: ({ children }) => {
        const offset = highlight && typeof children === 'string' ? children.indexOf(highlight) : -1
        if (offset < 0 || !highlight || typeof children !== 'string') return <p>{children}</p>
        return <p>{children.slice(0, offset)}<mark>{highlight}</mark>{children.slice(offset + highlight.length)}</p>
      },
      a: ({ href, children }) => <a href={href} target="_blank" rel="noreferrer">{children}</a>,
      table: ({ children }) => <div className="zz-table-scroll" tabIndex={0}><table>{children}</table></div>,
      img: ({ src, alt }) => typeof src === 'string' && src.length > 0
        ? <SourceImage api={api} token={token} src={src} alt={alt || '来源配图'} />
        : null,
    }}>{markdown}</Markdown>
  </div>
}
