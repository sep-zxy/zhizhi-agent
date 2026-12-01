import { zipSync, strToU8 } from 'fflate'
import { describe, expect, it } from 'vitest'
import { LlamaIndexTsDocumentParser } from '../src/index.ts'

const parser = new LlamaIndexTsDocumentParser()
const DOCX_TYPE = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
const OOXML_DOC = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main'
const OOXML_REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
const ZIP_REL = 'http://schemas.openxmlformats.org/package/2006/relationships'
const SMALL_PNG = Uint8Array.from(Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+XH1sAAAAASUVORK5CYII=', 'base64'))

function docxFixture(): Uint8Array {
  return zipSync({
    '[Content_Types].xml': strToU8(`<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Default Extension="png" ContentType="image/png"/><Override PartName="/word/document.xml" ContentType="${DOCX_TYPE}.main+xml"/></Types>`),
    '_rels/.rels': strToU8(`<Relationships xmlns="${ZIP_REL}"><Relationship Id="rId1" Type="${OOXML_REL}/officeDocument" Target="word/document.xml"/></Relationships>`),
    'word/_rels/document.xml.rels': strToU8(`<Relationships xmlns="${ZIP_REL}"><Relationship Id="rId1" Type="${OOXML_REL}/image" Target="media/picture.png"/></Relationships>`),
    'word/document.xml': strToU8(`<w:document xmlns:w="${OOXML_DOC}" xmlns:r="${OOXML_REL}" xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture"><w:body><w:p><w:r><w:t>配图之前</w:t></w:r></w:p><w:p><w:r><w:drawing><wp:inline><wp:docPr id="1" name="picture" descr="示例图片"/><a:graphic><a:graphicData><pic:pic><pic:blipFill><a:blip r:embed="rId1"/></pic:blipFill></pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r></w:p><w:p><w:r><w:t>配图之后</w:t></w:r></w:p></w:body></w:document>`),
    'word/media/picture.png': SMALL_PNG,
  })
}

function pdfFixture(pageText: readonly string[]): Uint8Array {
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    `<< /Type /Pages /Kids [${pageText.map((_, i) => `${4 + i * 2} 0 R`).join(' ')}] /Count ${pageText.length} >>`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ]
  for (const [index, text] of pageText.entries()) {
    const lines = text.split('\n').map((line, row) => `BT /F1 10 Tf 10 ${770 - row * 12} Td (${line}) Tj ET`)
    const stream = text ? lines.join('\n') : ''
    objects.push(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${5 + 2 * index} 0 R >>`,
      `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
    )
  }
  let rendered = '%PDF-1.4\n'
  const offsets = ['0000000000 65535 f \n']
  for (const [index, object] of objects.entries()) {
    offsets.push(`${String(rendered.length).padStart(10, '0')} 00000 n \n`)
    rendered += `${index + 1} 0 obj\n${object}\nendobj\n`
  }
  const xrefOffset = rendered.length
  return strToU8(`${rendered}xref\n0 ${offsets.length}\n${offsets.join('')}trailer\n<< /Size ${offsets.length} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`)
}

describe('LlamaIndexTS 文档解析', () => {
  it('为 Markdown 和 TXT 保留标题层级与有序切片', async () => {
    const markdown = '# 总览\n\n引言\n\n## 方案\n\n主体\n\n### 细节\n\n重要信息'
    for (const mimeType of ['text/markdown', 'text/plain']) {
      const result = await parser.parse({ mimeType, bytes: strToU8(markdown) })
      expect(result.title).toBe('总览')
      expect(result.plainMarkdown).toBe(markdown)
      expect(result.chunks.map(chunk => [chunk.chunkIndex, chunk.anchorLabel, chunk.headingPath])).toEqual([
        [0, '§1', ['总览']], [1, '§2', ['总览', '方案']], [2, '§3', ['总览', '方案', '细节']],
      ])
    }
  })

  it('读取 DOCX 正文、解包原图并按正文位置生成资产引用', async () => {
    const result = await parser.parse({ mimeType: DOCX_TYPE, bytes: docxFixture(), filename: '配图文档.docx' })
    expect(result.title).toBe('配图文档')
    expect(result.plainMarkdown).toMatch(/配图之前\s+!\[示例图片\]\(asset:\/\/word-image-1\.png\)\s+配图之后/)
    expect(result.extractedAssets).toEqual([{ name: 'word-image-1.png', data: SMALL_PNG, contentType: 'image/png', caption: '文档配图 1' }])
    expect(result.chunks[0]?.markdown).toContain('asset://word-image-1.png')
  })

  it('从文本 PDF 读取页码锚点并按字符预算切分', async () => {
    const bytes = pdfFixture([`${'Page one sentence. '.repeat(4)}\n`.repeat(38).trimEnd(), 'Second page with selectable text.'])
    const result = await parser.parse({ mimeType: 'application/pdf', bytes, filename: 'test.pdf' })
    expect(result.title).toBe('test')
    expect(result.chunks.filter(chunk => chunk.anchorLabel === 'P1').length).toBeGreaterThan(1)
    expect(result.chunks.at(-1)).toMatchObject({ anchorLabel: 'P2', markdown: 'Second page with selectable text.' })
    expect(result.chunks.every(chunk => chunk.markdown.length <= 2_200)).toBe(true)
  })

  it('为空白 PDF 返回明确的 OCR 后续提示', async () => {
    await expect(parser.parse({ mimeType: 'application/pdf', bytes: pdfFixture(['']) })).rejects.toMatchObject({
      code: 'VALIDATION_FAILED',
      message: '未检测到可选中文本（扫描版 PDF 支持将在后续 OCR 能力域补齐）',
    })
  })
})
