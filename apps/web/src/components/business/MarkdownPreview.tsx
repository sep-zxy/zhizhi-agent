import { useEffect, useState, type ReactElement } from 'react'
import { createPortal } from 'react-dom'
import Markdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import type { ZhizhiApiClient } from '@zhizhi/client-core'

export function SourceImage({ api, token, src, alt }: {
  readonly api: ZhizhiApiClient
  readonly token: string
  readonly src: string
  readonly alt: string
}): ReactElement {
  const [expanded, setExpanded] = useState(false)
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
  if (url && isAsset && /^\d{2,}:\d\d(?::\d\d)? · /.test(alt)) {
    return <>
      <button className="zz-frame" type="button" aria-label={`放大截图，${alt}`} aria-haspopup="dialog" onClick={() => setExpanded(true)}>
        <img src={url} alt={alt} loading="lazy" onError={() => setFailed(src)} />
        <span>{alt}<span aria-hidden="true">⤢</span></span>
      </button>
      {expanded && createPortal(
        <dialog className="zz-dialog zz-frame-zoom" aria-label={alt} ref={(element) => {
          if (element && !element.open) element.showModal()
        }} onClose={() => setExpanded(false)} onClick={(event) => {
          if (event.target === event.currentTarget) event.currentTarget.close()
        }}>
          <form method="dialog"><strong>{alt}</strong><button aria-label="关闭截图" type="submit">×</button></form>
          <img src={url} alt={alt} />
        </dialog>, document.body)}
    </>
  }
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
