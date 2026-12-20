import { execFile } from 'node:child_process'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import { ZhizhiError } from '@zhizhi/errors'

const execFileAsync = promisify(execFile)

// 以单次上传耗时和云端解码时限为预算，按约三分半分段，优先在停顿处分割。
export const CHUNK_SECONDS = 210

export function audioCuts(duration: number, pauses: number[]): number[] {
  const count = Math.ceil(duration / CHUNK_SECONDS)
  const cuts: number[] = []
  for (let i = 1; i < count; i++) {
    const target = i * duration / count
    let closest = target
    let distance = 12
    for (const pause of pauses) {
      if (pause > target + distance) break
      if (Math.abs(pause - target) < distance) {
        closest = pause
        distance = Math.abs(pause - target)
      }
    }
    cuts.push(closest)
  }
  return cuts
}

interface AudioPart {
  readonly bytes: Uint8Array
  readonly startSec: number
  readonly endSec: number
}

/** 长媒体先流式落盘。用 FFmpeg 实际输出的时间表定位每段，避免按估算时长累计偏差。 */
export async function* splitAudio(
  media: string | Response,
  ffmpegPath: string,
  signal?: AbortSignal,
): AsyncGenerator<AudioPart> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'zhizhi-asr-'))
  try {
    const input = typeof media === 'string' ? path.resolve(media) : path.join(dir, 'input')
    if (typeof media !== 'string') {
      if (!media.body) throw new ZhizhiError({ code: 'PLUGIN_UNAVAILABLE', message: 'Empty ASR media' })
      await fs.writeFile(input, media.body, { signal })
    }
    const options = { cwd: dir, timeout: 120_000, maxBuffer: 4 * 1024 * 1024, ...(signal ? { signal } : {}) }
    const args = [
      '-nostdin', '-hide_banner', '-nostats', '-protocol_whitelist', 'file', '-threads', '1',
      '-i', input, '-map', '0:a:0', '-vn', '-ac', '1', '-ar', '16000',
    ]
    const scan = await execFileAsync(ffmpegPath, [
      ...args, '-af', 'silencedetect=noise=-32dB:d=0.32', '-progress', 'pipe:1', '-f', 'null', '-',
    ], options)
    const duration = Number(scan.stdout.match(/out_time_us=\d+/g)?.at(-1)?.split('=')[1]) / 1e6
    if (!Number.isFinite(duration) || duration <= 0) {
      throw new ZhizhiError({ code: 'PLUGIN_UNAVAILABLE', message: 'Invalid FFmpeg audio duration' })
    }
    const pauses = [...scan.stderr.matchAll(/silence_end: ([\d.]+) \| silence_duration: ([\d.]+)/g)]
      .map(match => Number(match[1]) - Number(match[2]) / 2)
    const cuts = audioCuts(duration, pauses)
    await execFileAsync(ffmpegPath, [
      ...args, '-loglevel', 'error', '-c:a', 'libmp3lame', '-b:a', '64k', '-threads', '1',
      '-f', 'segment', '-segment_list', 'parts.csv',
      ...(cuts.length ? ['-segment_times', cuts.join(',')] : ['-segment_time', String(CHUNK_SECONDS + 1)]),
      '-reset_timestamps', '1', 'part-%06d.mp3',
    ], options)
    const rows = (await fs.readFile(path.join(dir, 'parts.csv'), 'utf8')).trim().split(/\r?\n/)
    for (const row of rows) {
      signal?.throwIfAborted()
      const [name, start, end] = row.split(',')
      const startSec = Number(start)
      const endSec = Number(end)
      if (!name || !/^part-\d+\.mp3$/.test(name) || !(startSec >= 0 && endSec > startSec)) {
        throw new ZhizhiError({ code: 'SCHEMA_INVALID', message: 'Invalid FFmpeg audio manifest' })
      }
      yield { startSec, endSec, bytes: await fs.readFile(path.join(dir, name)) }
    }
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
}
