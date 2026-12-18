import type { ReactElement } from 'react'
import type { ZhizhiApiClient } from '@zhizhi/client-core'
import Markdown from 'react-markdown'
import remarkGfm from 'remark-gfm'

export function MarkdownPreview({
  markdown,
  accessToken,
  api,
  allowRemoteImages = true,
}: {
  readonly markdown: string
  readonly accessToken: string
  readonly api: ZhizhiApiClient
  readonly allowRemoteImages?: boolean
}): ReactElement {
  return (
    <div className="space-y-3 text-sm leading-7 text-ink">
      <Markdown
        remarkPlugins={[remarkGfm]}
        urlTransform={(url, attribute) => {
          if (url.startsWith('asset://')) {
            return api.resolveAssetUrl(accessToken, url)
          }
          // Git drafts should not cause network requests to external image hosts on preview.
          if (attribute === 'src' && !allowRemoteImages) return ''
          if (/^(https?:\/\/|mailto:|\/)/i.test(url)) {
            return url
          }
          return ''
        }}
        components={{
          h1: ({ children }) => (
            <h1 className="border-b border-line pb-2 text-lg font-semibold text-ink">{children}</h1>
          ),
          h2: ({ children }) => (
            <h2 className="mt-4 text-base font-semibold text-ink">{children}</h2>
          ),
          h3: ({ children }) => (
            <h3 className="mt-3 text-sm font-medium text-brand">{children}</h3>
          ),
          h4: ({ children }) => (
            <h4 className="mt-2.5 text-sm font-medium text-ink">{children}</h4>
          ),
          p: ({ children }) => <p className="my-2">{children}</p>,
          ul: ({ children }) => <ul className="my-2 list-disc space-y-1 pl-5">{children}</ul>,
          ol: ({ children }) => <ol className="my-2 list-decimal space-y-1 pl-5">{children}</ol>,
          li: ({ children }) => <li className="leading-relaxed">{children}</li>,
          blockquote: ({ children }) => (
            <blockquote className="my-2 border-l-4 border-brand bg-leaf px-3 py-1.5 text-ink">
              {children}
            </blockquote>
          ),
          code: ({ children, className }) => {
            const isBlock = Boolean(className)
            if (isBlock) {
              return (
                <code className="block overflow-x-auto rounded-lg bg-dark p-3 font-mono text-xs text-anti">
                  {children}
                </code>
              )
            }
            return (
              <code className="rounded bg-leaf px-1.5 py-0.5 font-mono text-xs text-ink">
                {children}
              </code>
            )
          },
          a: ({ href, children }) => (
            <a
              href={href}
              target="_blank"
              rel="noreferrer"
              className="font-semibold text-brand underline underline-offset-2 hover:text-ink"
            >
              {children}
            </a>
          ),
          table: ({ children }) => (
            <div className="my-3 overflow-x-auto">
              <table className="w-full border-collapse text-xs">{children}</table>
            </div>
          ),
          th: ({ children }) => (
            <th className="border border-line bg-leaf px-2.5 py-1.5 text-left font-medium text-ink">
              {children}
            </th>
          ),
          td: ({ children }) => <td className="border border-line px-2.5 py-1.5">{children}</td>,
          img: ({ src, alt }) => {
            if (!src) return null
            return (
              <span className="my-3 block overflow-hidden rounded-lg border border-line bg-surface">
                <img
                  src={src}
                  alt={alt ?? '关键帧截图'}
                  loading="lazy"
                  className="max-h-96 w-full bg-dark object-contain"
                />
                {alt ? (
                  <span className="block border-t border-line px-3 py-1.5 text-xs text-muted">
                    {alt}
                  </span>
                ) : null}
              </span>
            )
          },
        }}
      >
        {markdown}
      </Markdown>
    </div>
  )
}
