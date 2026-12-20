import { describe, expect, it } from 'vitest'
import { illustrateGuide, planVideoFrames } from '../src/video-frames.ts'

describe('逐字稿选帧', () => {
  const rows = [
    { startSec: 0, endSec: 2, text: '开场' },
    { startSec: 8, endSec: 16, text: '对比两种解法' },
    { startSec: 101, endSec: 105, text: '看运行结果' },
  ]
  const reply = (frames: object[]) => ({
    text: JSON.stringify({ frames }), modelId: 'test', provider: 'test', tokensUsed: 8, isFaux: false,
  })

  it('通读全文后按指定语句取中点、排序去重，导读在对应小节展示实图', async () => {
    const plan = await planVideoFrames('示例', rows, async ({ userPrompt }) => {
      expect(userPrompt).toContain('开场')
      expect(userPrompt).toContain('看运行结果')
      return reply([{ segment: 3, caption: '结果' }, { segment: 2, caption: '解法' }, { segment: 3, caption: '结果' }])
    }, {})
    expect(plan.targets.map(t => t.timestampSec)).toEqual([12, 103])
    const illustrated = illustrateGuide('## 00:00 起因\n\n第一章\n\n## 01:40 结论\n\n第二章',
      plan.targets.map((t, i) => ({ ...t, id: String(i), url: `asset://${i}` })))
    expect(illustrated).toContain('第一章\n\n![00:12 · 解法](asset://0)\n\n## 01:40')
    expect(illustrated).toContain('第二章\n\n![01:43 · 结果](asset://1)')
  })

  it('尊重零张的决定，拒绝越界字幕行', async () => {
    await expect(planVideoFrames('口播', rows, async () => reply([]), {})).resolves.toMatchObject({ targets: [] })
    await expect(planVideoFrames('口播', rows, async () => reply([{ segment: 4, caption: '越界' }]), {}))
      .rejects.toMatchObject({ code: 'SCHEMA_INVALID' })
  })
})
