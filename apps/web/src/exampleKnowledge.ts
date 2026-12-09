// Read-only examples shared by the map and its linked previews in the v3.2 design.
export const exampleCards = {
  boundary: {
    title: '异步任务的错误边界', topics: ['工程实践', '系统设计'], version: 'v3',
    source: 'Git 架构总结', status: '未练过',
    body: '错误边界决定了失败在哪里被隔离，以及其他并发任务能否继续执行。将可恢复的瞬态错误留在单任务内处理并记录，将系统级故障向上报告，让调用方决定是否停止整批任务。',
    practice: '并发同步一批文档时，一份文档拉取失败，如何保留其余文档的成功结果？',
  },
  retry: {
    title: 'HTTP 幂等与重试防重策略', topics: ['系统设计'], version: 'v2',
    source: '分布式事务幂等设计白皮书', status: '出题中',
    body: '网络超时后，请求可能已经执行。写接口可以使用幂等键关联同一业务意图，在服务端记录处理结果，供重试请求复用。',
    practice: '支付请求超时后，客户端用同一幂等键重试，服务端应如何处理？',
  },
  snapshot: {
    title: 'React 状态更新与渲染快照', topics: ['前端开发'], version: 'v3',
    source: '深入理解 React 并发渲染与快照', status: '未练过',
    body: '每次渲染都有独立的状态快照。事件处理器和异步回调会捕获创建时的状态，当下一次更新依赖前值时，可以使用函数式更新。',
    practice: '同一个事件处理器连续三次递增计数时，怎样让每次更新都读到上一次的结果？',
  },
  cache: {
    title: '缓存击穿与一致性失效边界', topics: ['系统设计'], version: 'v1',
    source: '网页资料与对话整理', status: '有错题',
    body: '热点键过期后，请求可能同时回源。可以合并回源请求，也可以使用逻辑过期。对于不存在的键，短期缓存空值可以减少重复查询。',
    practice: '某个热门商品的缓存刚好过期，大量请求同时到达时，如何避免重复回源？',
  },
} as const

export type ExampleCardKey = keyof typeof exampleCards
export const cardKeys = Object.keys(exampleCards) as ExampleCardKey[]
export const topics = [...new Set(cardKeys.flatMap(key => [...exampleCards[key].topics]))]
export const readyCards = cardKeys.filter(key => exampleCards[key].status === '未练过')

export const exampleWrongs = [
  { card: 'cache', title: '缓存穿透与空值缓存 TTL 选型判断', dimension: '情境应用', count: 2 },
  { card: 'boundary', title: 'Promise.all 与单任务错误隔离区别', dimension: '认知理解', count: 1 },
  { card: 'retry', title: '非幂等 POST 重试导致重复扣款排查', dimension: '情境应用', count: 1 },
] as const
