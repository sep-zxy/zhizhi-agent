import { createHash } from 'node:crypto'
import { ZhizhiError } from '@zhizhi/errors'
import { unzipSync } from 'fflate'
import mammoth from 'mammoth'
import type { ParsedDocumentAsset } from './index.ts'

// Mammoth exports the Markdown writer with the same signature as its typed HTML writer.
const markdownWriter = mammoth as typeof mammoth & { convertToMarkdown: typeof mammoth.convertToHtml }
const MAX_EXPANDED_BYTES = 64 * 1024 * 1024
const MAX_IMAGE_BYTES = 8 * 1024 * 1024
const MAX_ZIP_ENTRIES = 10_000
const IMAGE_TYPES: Readonly<Record<string, string>> = {
  jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif', webp: 'image/webp', bmp: 'image/bmp',
}

function digest(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex')
}

export async function readDocx(bytes: Uint8Array, signal?: AbortSignal): Promise<{
  readonly markdown: string
  readonly assets: ParsedDocumentAsset[]
  readonly warnings: string[]
}> {
  let hasDocument = false
  let expandedBytes = 0
  let entryCount = 0
  const warnings: string[] = []
  const files = unzipSync(bytes, {
    filter(entry) {
      expandedBytes += entry.originalSize
      entryCount += 1
      if (expandedBytes > MAX_EXPANDED_BYTES || entryCount > MAX_ZIP_ENTRIES) {
        throw new ZhizhiError({ code: 'VALIDATION_FAILED', message: 'Word 文档解压后的大小或文件数量超过限制' })
      }
      if (entry.name === 'word/document.xml') hasDocument = true
      const extension = /^word\/media\/[^/]+\.([a-z]+)$/i.exec(entry.name)?.[1]?.toLowerCase()
      if (!extension || !IMAGE_TYPES[extension]) return false
      if (entry.originalSize > MAX_IMAGE_BYTES) {
        warnings.push('已跳过超过大小限制的 Word 内嵌图片')
        return false
      }
      return true
    },
  })
  if (!hasDocument) throw new ZhizhiError({ code: 'VALIDATION_FAILED', message: '未检测到有效的 Word DOCX 文档' })

  const assetsByHash = new Map<string, ParsedDocumentAsset>()
  for (const [name, data] of Object.entries(files)) {
    if (!data.length) continue
    const extension = name.split('.').at(-1)?.toLowerCase() ?? ''
    const contentType = IMAGE_TYPES[extension]
    if (!contentType) continue
    const hash = digest(data)
    if (assetsByHash.has(hash)) continue
    const index = assetsByHash.size + 1
    assetsByHash.set(hash, { name: `word-image-${index}.${extension}`, data, contentType, caption: `文档配图 ${index}` })
  }

  const used = new Set<ParsedDocumentAsset>()
  const result = await markdownWriter.convertToMarkdown({ buffer: Buffer.from(bytes) }, {
    externalFileAccess: false,
    includeEmbeddedStyleMap: false,
    convertImage: mammoth.images.imgElement(async (image) => {
      signal?.throwIfAborted()
      if (!Object.values(IMAGE_TYPES).includes(image.contentType)) return { src: '' }
      const asset = assetsByHash.get(digest(await image.readAsBuffer()))
      if (!asset) return { src: '' }
      used.add(asset)
      // Mammoth 会对标点做 Markdown 转义，先返回纯字母数字占位符。
      return { src: `ZHIZHIWORDIMAGE${asset.name.match(/\d+/)?.[0] ?? ''}PLACEHOLDER` }
    }),
  })
  signal?.throwIfAborted()
  let markdown = result.value.trim()
  for (const asset of used) {
    const index = /\d+/.exec(asset.name)?.[0]
    markdown = markdown.replaceAll(`](ZHIZHIWORDIMAGE${index}PLACEHOLDER)`, `](asset://${asset.name})`)
  }
  const unreferenced = [...assetsByHash.values()].filter(asset => !used.has(asset))
  if (unreferenced.length) {
    markdown = [markdown, '## 文档配图', ...unreferenced.map(asset => `![${asset.caption}](asset://${asset.name})`)].filter(Boolean).join('\n\n')
  }
  if (result.messages.length) warnings.push('部分 Word 元素无法保留原布局，已提取可读正文和配图')
  return { markdown, assets: [...assetsByHash.values()], warnings: [...new Set(warnings)] }
}
