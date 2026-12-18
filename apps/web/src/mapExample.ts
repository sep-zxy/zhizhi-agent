import { cardKeys, exampleCards, type ExampleCardKey } from './exampleKnowledge.ts'

interface MapItem {
  kind: 'topic' | 'card' | 'concept' | 'gap'
  title: string
  description: string
  x: number
  y: number
  card?: ExampleCardKey
}

const items = {
  engineering: { kind: 'topic', title: '工程实践', x: 20, y: 16, description: '从实际任务出发，梳理工程中的问题与处理方法。' },
  system: { kind: 'topic', title: '系统设计', x: 46, y: 60, description: '围绕失败恢复、重试和缓存，理解系统之间的边界。' },
  frontend: { kind: 'topic', title: '前端开发', x: 84, y: 20, description: '探索界面状态、渲染快照和异步执行时机。' },
  boundary: { kind: 'card', title: exampleCards.boundary.title, x: 22, y: 53, card: 'boundary', description: exampleCards.boundary.body },
  promise: { kind: 'concept', title: 'Promise 错误传播机制', x: 8, y: 37, description: '未处理的 rejection 沿 Promise 链传播，直到遇到处理它的 catch。' },
  microtask: { kind: 'concept', title: '微任务队列执行时机', x: 62, y: 15, description: '当前任务完成后，事件循环会先清空微任务队列，再处理后续任务。' },
  gap: { kind: 'gap', title: 'AbortSignal 主动取消', x: 42, y: 16, description: '从异步任务的错误边界出发，进一步了解调用方如何传播取消信号，并释放正在使用的资源。' },
  retry: { kind: 'card', title: 'HTTP 幂等与重试防重', x: 31, y: 85, card: 'retry', description: exampleCards.retry.body },
  cache: { kind: 'card', title: '缓存击穿与一致性失效', x: 64, y: 84, card: 'cache', description: exampleCards.cache.body },
  snapshot: { kind: 'card', title: 'React 状态更新与快照', x: 84, y: 56, card: 'snapshot', description: exampleCards.snapshot.body },
} satisfies Record<string, MapItem>

export type MapKey = keyof typeof items
export const mapKeys = Object.keys(items) as MapKey[]
export function mapItem(key: MapKey): MapItem {
  return items[key]
}

interface MapEdge {
  from: MapKey
  to: MapKey
  kind: 'membership' | 'prerequisite' | 'relation' | 'gap'
}

const memberships = mapKeys.filter(key => items[key].kind === 'topic').flatMap(topic =>
  cardKeys.filter(key => exampleCards[key].topics.some(title => title === items[topic].title))
    .map(card => ({ from: topic, to: card, kind: 'membership' as const })),
)

export const mapEdges: MapEdge[] = [
  ...memberships,
  { from: 'boundary', to: 'promise', kind: 'prerequisite' },
  { from: 'boundary', to: 'microtask', kind: 'prerequisite' },
  { from: 'boundary', to: 'gap', kind: 'gap' },
  { from: 'boundary', to: 'retry', kind: 'relation' },
  { from: 'retry', to: 'cache', kind: 'relation' },
  { from: 'microtask', to: 'snapshot', kind: 'relation' },
  { from: 'cache', to: 'snapshot', kind: 'relation' },
]

export function neighbors(key: MapKey) {
  return mapEdges.filter(edge => edge.from === key || edge.to === key).map(edge => ({
    key: edge.from === key ? edge.to : edge.from,
    relation: edge.kind === 'prerequisite'
      ? (edge.from === key ? '前置知识' : '后续知识')
      : { membership: '主题归属', relation: '相关知识', gap: '推荐补齐' }[edge.kind],
  }))
}

export function visibleMapKeys(center: MapKey, depth: number) {
  if (depth === 0) return mapKeys
  const visible = new Set<MapKey>([center])
  let frontier = [center]
  for (let layer = 0; layer < depth; layer++) {
    frontier = frontier.flatMap(key => neighbors(key).map(node => node.key)).filter(key => !visible.has(key))
    for (const key of frontier) visible.add(key)
  }
  return mapKeys.filter(key => visible.has(key))
}

export const kindNames = { topic: '主题', card: '知识卡', concept: '相关概念', gap: '推荐补齐' }
export function kindLabel(key: MapKey) {
  const { kind } = items[key]
  return kind === 'topic' ? `主题 · ${neighbors(key).length} 张卡` : kindNames[kind]
}
