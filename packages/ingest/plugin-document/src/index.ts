import { mintPluginId } from '@zhizhi/brand'
import type { TenantContext } from '@zhizhi/contracts'
import { ZhizhiError } from '@zhizhi/errors'
import type { PluginExtractRuntime, PreflightEstimate, RawExtractedBundle, RawIngestInput, SourcePlugin } from '@zhizhi/plugin-sdk'

export const DOCUMENT_PLUGIN_ID = mintPluginId('document')

class DocumentSourcePlugin implements SourcePlugin {
  readonly pluginId = DOCUMENT_PLUGIN_ID
  readonly displayName = '本地文档采集插件'
  readonly mode = 'in_process'
  readonly supportedTypes = ['local_file'] as const
  readonly needsSubLoop = true

  async healthcheck(): Promise<{ ok: boolean; detail: string }> {
    return { ok: true, detail: 'Local document plugin ready' }
  }

  async preflight(input: RawIngestInput, _tenant: TenantContext): Promise<PreflightEstimate> {
    const estimatedChars = input.rawBytes?.length ?? 0
    return {
      estimatedChars,
      requiresSubLoop: true,
      ...(estimatedChars > 6_000 ? { warningMessage: '长文档可能分批解析并生成多张候选知识卡' } : {}),
    }
  }

  async extract(input: RawIngestInput, _tenant: TenantContext, runtime?: PluginExtractRuntime): Promise<RawExtractedBundle> {
    if (input.sourceType !== 'local_file' || !input.rawBytes?.length || !input.mimeType) {
      throw new ZhizhiError({ code: 'VALIDATION_FAILED', message: '本地文档缺少文件内容或媒体类型' })
    }
    const parser = runtime?.capabilities?.docParser
    if (!parser) throw new ZhizhiError({ code: 'PLUGIN_UNAVAILABLE', message: '文档解析能力暂不可用' })
    await runtime.onProgress?.('fetching_meta', 20, '正在读取文档内容与配图')
    const rawFilename = input.metadata?.['filename']
    const filename = typeof rawFilename === 'string' ? rawFilename : input.titleHint
    const document = await parser.parse({
      bytes: input.rawBytes,
      mimeType: input.mimeType,
      ...(filename ? { filename } : {}),
      ...(runtime.signal ? { signal: runtime.signal } : {}),
    })
    return {
      title: (input.titleHint?.trim() || document.title).slice(0, 200),
      originKind: 'local_document',
      originLabel: filename || document.title,
      anchors: [...new Set(document.chunks.map(chunk => chunk.anchorLabel))],
      rawBody: document.plainMarkdown,
      chunks: document.chunks,
      binaryAssets: [...document.extractedAssets],
      warnings: document.warnings,
      needsAsr: false,
      needsKeyframes: false,
    }
  }
}

export function createDocumentPlugin(): SourcePlugin {
  return new DocumentSourcePlugin()
}
