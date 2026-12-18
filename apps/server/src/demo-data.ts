import { createHash } from 'node:crypto'
import { and, eq } from 'drizzle-orm'
import { mintDraftId, mintQuestionId, mintSourceId, type TopicId } from '@zhizhi/brand'
import { McqQuestionPayloadSchema, SourcesFrontmatterSchema, type TenantContext } from '@zhizhi/contracts'
import { cardQuestions, rawSources, wikiCards, withTenant } from '@zhizhi/db'
import { WikiService } from '@zhizhi/domain-wiki'
import { DbJobQueue } from '@zhizhi/jobs'
import type { ServerDependencies } from './app.ts'

const channels = [
  ['video_note', 'bilibili', '哔哩哔哩'],
  ['web_article', 'web-article', '网页文章'],
  ['local_file', 'document', '本地文档'],
  ['chat_excerpt', 'pasted-text', '对话摘录'],
  ['video_note', 'douyin', '抖音'],
] as const

// 每组材料包含标题、主题、两条提炼结果与一个可验证的例子。
const materials = [
  ['如何学会一段程序？从复述到迁移', '工程实践', '先定义输入和输出', '先写出具体输入，再写出期望结果，最后才动手实现。', '在边界条件下检验规则', '订单去重时保留最早的一条，时间相同或跨时区时该如何取舍？'],
  ['构建高效的检索系统：从关键词到向量', '工程实践', '关键词和向量如何互补', '专有名词适合精确匹配，换一种说法时可用语义查找补足。', '用查询样本评估召回', '输入“撤销订单”和“取消购买”，看前五条能否找到同一流程。'],
  ['交互原型评审记录 · 第三版', '阅读方法', '如何识别可靠的证据', '先厘清主张，然后查找证据的来源与局限性。', '把观察和解释分开', '用户停顿了十秒是观察，没看懂按钮只是一个可能的解释。'],
  ['开发笔记：为什么一次查询会被阻塞？', '工程实践', '缩短事务持锁时间', '让事务只包含需要原子提交的操作，避免让其他请求等待网络。', '用日志定位并发故障', '把两个请求的加锁时间画到同一条时间线上，标出实际的等待区间。'],
  ['三个光线技巧，拍出有层次的风景', '认知科学', '画面中的视觉焦点', '视线往往会落在局部对比强的位置。先确定主角，再安排明暗层次。', '逆光中的曝光选择', '日落时分别对人物与天空测光，观察剪影和云层细节的变化。'],
  ['软件开发中常见的七种思维误区', '工程实践', '异步任务与错误传播', '用独立的任务边界避免级联异常。', '工程实践中的幂等设计', '同一付款通知投递两次，订单也只能增加一次余额。'],
  ['用故事讲清复杂的技术问题', '阅读方法', '一页纸读懂复杂概念', '让复杂概念更容易追溯和复用，别忘了给每个结论留下可核对的出处。', '类比的适用范围', '用排队比喻调度时，要说明优先级可能改变服务顺序。'],
  ['新手指南：从用户反馈中发现需求', '认知科学', '信息不对称如何影响判断', '回到当事人做选择的时刻，列出当时能看到的选项和信息。', '访谈里的开放问题', '请对方复述上次找资料的经过，记录实际用过的工具。'],
  ['用日志定位并发故障', '工程实践', '消息队列的重试机制', '对短暂故障限制重试次数，并为重复投递保留可识别的标记。', '串联一次请求', '沿着请求编号查找生产、投递和消费三个时刻。'],
  ['提升学习效率的四个小技巧', '阅读方法', '为什么看过的内容很快就忘了？', '短时的熟悉感不代表理解。用主动回忆检验自己的记忆，并给下次练习留下线索。', '理解记忆中的提取练习', '合上文章，用自己的话写出关键观点，再与原文逐项对照。'],
  ['学习笔记：阅读之后的五分钟', '阅读方法', '输出与主动学习', '从记忆里写下三个关键点，再回看遗漏的部分。', '知识卡的双向链接', '在笔记中标明一个概念的前提，并从前提页找回它的应用。'],
  ['阅读时我们能记住多少信息？', '认知科学', '避免工作记忆超载', '把需要同时比较的信息放在同一处，减少来回切换。', '认知心理学的起点', '比较逐字阅读和分组阅读两组号码时的回忆情况。'],
  ['一次线上事故复盘：缓存与数据库', '工程实践', '缓存失效的时间窗口', '数据修改和缓存刷新之间存在间隔，读请求可能拿到旧值。', '验证缓存一致性', '更新商品价格后立即多次读取，分别记录缓存和数据库的返回值。'],
  ['从参考文献追到原始实验', '阅读方法', '溯源阅读', '引用链越长，越需要检查原始论证中的条件。', '核对实验分组', '对照摘要和实验表格，看结论究竟适用于全部样本还是其中一组。'],
  ['我们为什么高估自己的判断？', '认知科学', '确认偏误', '已有的假设会影响我们优先搜集哪一类证据。', '寻找反例', '相信新版提升了效率时，也要检查首次使用者的完成时间。'],
  ['如何把一本书读成几个好问题', '阅读方法', '带着问题读目录', '把章标题改成具体的问题，读完检查能否独立作答。', '区分结论与论据', '为每条结论找到一段支持材料，再写出一个尚未回答的问题。'],
  ['为什么一条提醒会打断思路', '认知科学', '注意力切换成本', '重新建立上下文需要时间，连续中断会让复杂任务变慢。', '保留恢复线索', '暂停调试前写下当前假设和下一项检查，回来后从这里开始。'],
] as const

const editions = ['', '课堂笔记', '实践手册', '小组讨论', '案例复盘', '延伸阅读']
const entities = ['向量索引', '可用性测试', '逆光', '幂等键', '用户访谈', '消息队列', '双向链接', '工作记忆', '参考文献', '确认偏误', '注意力']
const applications = ['写一句可以复述的结论。', '给同伴讲清原因，并回答一个追问。', '列出实际动手时的第一步。', '交换例子，指出各自忽略的限制。', '回到当时的条件，找出改变结果的关键。', '换一个场景，检查结论是否仍然成立。']

function at<T>(list: readonly T[], index: number): T {
  const item = list[index]
  if (item === undefined) throw new RangeError('演示数据缺少第 ' + index + ' 项')
  return item
}

function sourceAt(index: number, tenant: TenantContext, now: number) {
  const [sourceType, pluginId, label] = at(channels, index % channels.length)
  const [subject, topic, first, summary, second, example] = at(materials, index % materials.length)
  const edition = Math.floor(index / materials.length)
  const suffix = edition ? ' · ' + editions[edition] : ''
  const title = subject + suffix
  const exercise = at(applications, edition)
  const id = mintSourceId()
  const createdAt = new Date(now - (index < 12 ? index * 4 : 48 + (index - 12) * 37) * 3600_000)
  const guide = index === 0
    ? '## 从几行伪代码开始\n\n先离开编辑器，在纸上写出程序的输入和输出，再逐个补齐业务规则。这一步决定了后续测试应该覆盖哪些条件。\n\n> 先描述一个具体的输入，再写出你期望看到的结果。\n\n## 检查边界\n\n换成一批重复订单，只保留时间最早的那条。这次需要考虑时区和排序不稳定的问题。\n\n## 再试一次\n\n隔天换一个例子重新实现一次。'
    : '## ' + first + '\n\n' + summary + '\n\n## ' + second + '\n\n' + example + '\n\n## 自己试一次\n\n' + exercise
  const firstExample = '比如要给订单去重，我会先写下同一个订单的两条记录，时间分别是 10:02 和 10:01。输出只有一条，留下 10:01。'
  const boundary = '先把时间换算到同一时区，再按时间比较。'
  const standardMarkdown = '# ' + title + '\n\n' + (index === 0
    ? [summary + firstExample, example, boundary + '要是时间完全相同，规则没说选谁，就先问清楚。输入顺序一换，结果不应该跟着变。',
      '第二天把订单换成重复消息，合上编辑器，再把规则讲一遍。'].join('\n\n')
    : '今天讨论的是「' + first + '」。' + summary + '\n\n来看一个例子。' + example + '\n\n' + exercise)
  const bodies = index === 0 ? [
    summary + '\n\n## 订单去重\n\n同一笔订单有两条记录，要求保留最早一条。\n\n'
      + '| 输入 | 预期输出 |\n| --- | --- |\n| 10:02、10:01 | 10:01 |\n| 10:01、10:02 | 10:01 |\n\n交换输入顺序，结果应保持一致。',
    boundary + '\n\n## 还要确认什么？\n\n- 同一订单的两个时间完全相同时，哪条优先？\n- 交换记录顺序后，保留的订单是否相同？\n\n'
      + '遇到平局先补齐规则，避免把输入顺序当成业务规则。',
  ] : [summary + '\n\n## 例子\n\n' + example, example + '\n\n## 动手试试\n\n' + exercise]
  const drafts = [first, second].map((name, i) => ({
    title: name + suffix, draftId: mintDraftId(), bodyMarkdown: at(bodies, i),
    candidateTopics: [topic], selectedByDefault: i === 0, requiresUserSave: true,
  }))
  const frontmatterJson = SourcesFrontmatterSchema.parse({
    schemaVersion: '1.0', sourceId: id, userId: tenant.userId, sourceType, title, pluginId,
    originRef: { kind: sourceType, label }, parseTrace: { parsedAt: createdAt.toISOString() },
    readingGuide: guide, wikiCardDrafts: index % 3 === 0 ? drafts : [],
  })
  const row = {
    id, title, userId: tenant.userId, pluginId, sourceType, standardMarkdown, frontmatterJson,
    contentHash: createHash('sha256').update(standardMarkdown).digest('hex'),
    disposition: 'wiki_card', createdAt, updatedAt: createdAt,
  }
  return { row, topic, first, summary, second, example, suffix, exercise, guide }
}

export async function seedDemo(deps: ServerDependencies, tenant: TenantContext) {
  const { dbHandle, storage, quiz } = deps
  const now = Date.now()
  const sources = Array.from({ length: 102 }, (_, i) => sourceAt(i, tenant, now))
  await withTenant(dbHandle, tenant, async (db) => {
    await db.insert(rawSources).values(sources.map(s => s.row))
  })
  // 种子卡自带题目，使用未注册自动出题处理器的独立队列。
  const wiki = new WikiService({ dbHandle, storage, jobs: new DbJobQueue(dbHandle) })
  const topics = new Map<string, TopicId>()
  for (const title of new Set(sources.map(s => s.topic))) {
    const topic = await wiki.createTopic(tenant, { title })
    topics.set(title, topic.id)
  }

  const saved = sources.filter((_, i) => i % 3 !== 0)
  for (let i = 0; i < 147; i++) {
    const source = at(saved, i % saved.length)
    const { row, topic, first, summary, second, example, suffix, exercise, guide } = source
    const series = Math.floor(i / saved.length)
    const title = (series === 2 ? at(entities, i - 2 * saved.length) : series === 0 ? first : second) + suffix
    const topicId = topics.get(topic)
    if (!topicId) throw new Error('演示主题不存在 ' + topic)
    const card = await wiki.createCard(tenant, {
      title, summary: series === 1 ? example : summary, bodyMarkdown: guide,
      cardKind: series === 0 ? 'concept' : series === 1 ? 'playbook' : 'entity',
      sourceRefs: [{ sourceId: row.id, title: row.title }], topicIds: [topicId],
    })
    const id = mintQuestionId()
    const correct = i % 3
    const alternatives = materials.filter(item => item[3] !== summary)
    const options = ['A', 'B', 'C'].map((key, j) => ({
      key, text: j === correct ? summary : at(alternatives, (i + j) % alternatives.length)[3],
    }))
    const questionJson = McqQuestionPayloadSchema.parse({
      kind: 'mcq', stem: '关于「' + first + '」，下列哪项最符合原文？',
      options, correctKeys: [at(options, correct).key], explanation: summary + ' ' + example,
    })
    // 模拟隔天重读旧资料再存卡，避免同一来源的卡在最近更新中总是相邻。
    const age = now - row.createdAt.getTime()
    const createdAt = new Date(now - Math.floor(age * at([0.95, 0.6, 0.35], series)))
    await withTenant(dbHandle, tenant, async (db) => {
      await db.update(wikiCards).set({ createdAt, updatedAt: createdAt })
        .where(and(eq(wikiCards.userId, tenant.userId), eq(wikiCards.id, card.id)))
      await db.insert(cardQuestions).values({
        id, userId: tenant.userId, cardId: card.id, cardVersionNo: 1, toolType: 'mcq',
        dimension: 'understanding', coverageSummary: exercise, questionJson, createdAt,
      })
    })
    if (i % 5 !== 0) await quiz.submitAttempt(tenant, {
      questionId: id, selectedKeys: [at(questionJson.options, (correct + Number(i % 5 === 1)) % 3).key],
    })
  }
}
