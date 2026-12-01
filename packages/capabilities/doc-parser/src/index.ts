import { assertNever } from '@zhizhi/brand'
import { ZhizhiError, isZhizhiError } from '@zhizhi/errors'
import { MarkdownNodeParser, SentenceSplitter } from '@llamaindex/core/node-parser'
import { Document } from '@llamaindex/core/schema'

export interface ParsedDocChunk {
  readonly chunkIndex: number
  readonly headingPath: readonly string[]
  readonly anchorLabel: string
  readonly markdown: string
}

export interface ParsedDocumentAsset {
  readonly name: string
  readonly contentType: string
  readonly data: Uint8Array
  readonly caption?: string
}

export interface ParsedDocumentResult {
  readonly title: string
  readonly plainMarkdown: string
  readonly chunks: readonly ParsedDocChunk[]
  readonly extractedAssets: readonly ParsedDocumentAsset[]
  readonly warnings: readonly string[]
}

export interface ParseDocumentInput {
  readonly bytes: Uint8Array
  readonly mimeType: string
  readonly filename?: string
  readonly signal?: AbortSignal
}

export interface DocumentParserProvider {
  parse(input: ParseDocumentInput): Promise<ParsedDocumentResult>
}

const MAX_DOCUMENT_SIZE = 20 * 1024 * 1024
const PDF_EMPTY_TEXT = '未检测到可选中文本（扫描版 PDF 支持将在后续 OCR 能力域补齐）'
const DOCX_MIME = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'

function documentKind(mime: string): 'markdown' | 'text' | 'pdf' | 'docx' {
  switch (mime.split(';')[0]?.trim().toLowerCase()) {
    case 'text/markdown':
    case 'text/x-markdown': return 'markdown'
    case 'text/plain': return 'text'
    case 'application/pdf': return 'pdf'
    case DOCX_MIME: return 'docx'
    default: throw new ZhizhiError({ code: 'VALIDATION_FAILED', message: '仅支持 MD、TXT、PDF 或 DOCX 文档' })
  }
}

function titleOf(markdown: string, filename?: string): string {
  const heading = /^#\s+(.+)$/m.exec(markdown)?.[1]?.trim().replace(/\s+#+$/, '')
  const fileTitle = filename?.split(/[/\\]/).at(-1)?.replace(/\.(?:md|txt|pdf|docx)$/i, '').trim()
  return (heading || fileTitle || '本地文档').slice(0, 200)
}

function decodeText(bytes: Uint8Array): string {
  const [first, second] = bytes
  const encoding = first === 0xff && second === 0xfe ? 'utf-16le' : first === 0xfe && second === 0xff ? 'utf-16be' : 'utf-8'
  return new TextDecoder(encoding, { fatal: true }).decode(bytes).replace(/\r\n?/g, '\n')
}

export class LlamaIndexTsDocumentParser implements DocumentParserProvider {
  private readonly markdownParser = new MarkdownNodeParser()
  private readonly sentenceSplitter = new SentenceSplitter({
    chunkSize: 2_200,
    chunkOverlap: 180,
    paragraphSeparator: '\n\n',
    // 使用字符数预算，使中文、英文文本共享相近的块大小。
    tokenizer: {
      encode: text => Uint32Array.from(text, char => char.codePointAt(0) ?? 0),
      decode: codePoints => Array.from(codePoints, codePoint => String.fromCodePoint(codePoint)).join(''),
    },
  })

  async parse(input: ParseDocumentInput): Promise<ParsedDocumentResult> {
    input.signal?.throwIfAborted()
    if (!input.bytes.length || input.bytes.length > MAX_DOCUMENT_SIZE) {
      throw new ZhizhiError({ code: 'VALIDATION_FAILED', message: '文档大小必须在 1 字节至 20 MB 之间' })
    }
    const kind = documentKind(input.mimeType)
    try {
      switch (kind) {
        case 'pdf': return await this.parsePdf(input)
        case 'docx': {
          const { readDocx } = await import('./docx.ts')
          const docx = await readDocx(input.bytes, input.signal)
          return this.parseMarkdown(docx.markdown, input.filename, docx.assets, docx.warnings)
        }
        case 'markdown':
        case 'text': return this.parseMarkdown(decodeText(input.bytes), input.filename, [], [])
        default: return assertNever(kind)
      }
    } catch (cause) {
      input.signal?.throwIfAborted()
      if (isZhizhiError(cause)) throw cause
      throw new ZhizhiError({ code: 'VALIDATION_FAILED', message: '文档无法读取，请检查文件格式、文本编码或是否损坏', cause })
    }
  }

  private parseMarkdown(
    markdown: string,
    filename: string | undefined,
    extractedAssets: readonly ParsedDocumentAsset[],
    warnings: readonly string[],
  ): ParsedDocumentResult {
    const plainMarkdown = markdown.trim()
    if (!plainMarkdown) throw new ZhizhiError({ code: 'VALIDATION_FAILED', message: '文档没有可提取的正文' })
    const chunks: ParsedDocChunk[] = []
    const sections = this.markdownParser.getNodesFromDocuments([new Document({ text: plainMarkdown })])
    for (const [index, section] of sections.entries()) {
      const headings = Object.entries(section.metadata)
        .flatMap(([key, value]) => /^Header_[1-6]$/.test(key) && typeof value === 'string' ? [{ level: Number(key.slice(-1)), value }] : [])
        .sort((a, b) => a.level - b.level)
      const lastHeading = headings.at(-1)
      // MarkdownNodeParser 把当前标题从 ATX 标题变为纯文本，切片里恢复标记。
      const sectionMarkdown = lastHeading ? `${'#'.repeat(lastHeading.level)} ${section.text}` : section.text
      for (const [part, text] of this.sentenceSplitter.splitText(sectionMarkdown).entries()) {
        if (!text.trim()) continue
        const anchorLabel = `§${index + 1}${part > 0 ? `.${part + 1}` : ''}`
        chunks.push({ chunkIndex: chunks.length, headingPath: headings.map(item => item.value), anchorLabel, markdown: text })
      }
    }
    return { title: titleOf(plainMarkdown, filename), plainMarkdown, chunks, extractedAssets, warnings }
  }

  private async parsePdf(input: ParseDocumentInput): Promise<ParsedDocumentResult> {
    const { PDFReader } = await import('@llamaindex/readers/pdf')
    const pages = await new PDFReader().loadDataAsContent(input.bytes)
    input.signal?.throwIfAborted()
    const chunks: ParsedDocChunk[] = []
    const sections: string[] = []
    let visibleChars = 0
    for (const [index, page] of pages.entries()) {
      const markdown = page.text.trim()
      if (!markdown) continue
      visibleChars += (markdown.match(/[\p{L}\p{N}]/gu) ?? []).length
      const pageNumber: unknown = page.metadata['page_number']
      const anchorLabel = `P${typeof pageNumber === 'number' ? pageNumber : index + 1}`
      sections.push(`## ${anchorLabel}\n\n${markdown}`)
      for (const text of this.sentenceSplitter.splitText(markdown)) {
        if (text) chunks.push({ chunkIndex: chunks.length, headingPath: [], anchorLabel, markdown: text })
      }
    }
    if (visibleChars < 8) throw new ZhizhiError({ code: 'VALIDATION_FAILED', message: PDF_EMPTY_TEXT, details: { warnings: [PDF_EMPTY_TEXT] } })
    const plainMarkdown = sections.join('\n\n')
    return { title: titleOf(plainMarkdown, input.filename), plainMarkdown, chunks, extractedAssets: [], warnings: [] }
  }
}
