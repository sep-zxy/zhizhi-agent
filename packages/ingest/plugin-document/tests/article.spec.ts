import { describe, expect, it } from 'vitest'
import { mintUserId } from '@zhizhi/brand'
import { parseWebArticle, webArticlePlugin } from '../src/article.ts'

describe('公开文章来源', () => {
  it('提取正文和标题，忽略脚本与导航', () => {
    const article = parseWebArticle(`<!doctype html><html><head><title>关于本地事务的实践笔记</title></head>
      <body><nav>返回列表</nav><article><h1>关于本地事务的实践笔记</h1>
      <p>业务结果与处理标记需要一起提交，否则提交中途失败会导致重试时漏单。</p>
      <p>这要求两次写入属于同一个数据库事务。</p></article><script>throw Error('忽略脚本')</script></body></html>`,
    new URL('https://example.com/article'))
    expect(article.title).toContain('本地事务')
    expect(article.rawBody).toContain('否则提交中途失败')
    expect(article.rawBody).not.toMatch(/返回列表|忽略脚本/)
  })

  it('拒绝本机地址，不发出 HTTP 请求', async () => {
    await expect(webArticlePlugin.extract({ sourceType: 'web_article', url: 'http://127.0.0.1/' },
      { userId: mintUserId(), role: 'user' })).rejects.toMatchObject({ code: 'VALIDATION_FAILED' })
  })
})
