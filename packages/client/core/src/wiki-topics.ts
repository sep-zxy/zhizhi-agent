import type { WikiCardSummary, WikiTopic } from '@zhizhi/contracts'

type TopicId = WikiTopic['id']
type TopicCard = Pick<WikiCardSummary, 'id' | 'topicIds'>

/** Browse with inherited membership. Keep direct topicIds intact for editing. */
export function buildTopicTree(topics: readonly WikiTopic[]) {
  const byId = new Map(topics.map(topic => [topic.id, topic]))
  const paths = new Map<TopicId, string>()
  const branches = new Map<TopicId, TopicId[]>()
  const heights = new Map<TopicId, number>()
  for (const topic of topics) {
    const branch: TopicId[] = []
    const names: string[] = []
    let current: WikiTopic | undefined = topic
    while (current && !branch.includes(current.id)) {
      branch.push(current.id)
      names.push(current.title)
      heights.set(current.id, Math.max(branch.length, heights.get(current.id) ?? 0))
      current = current.parentTopicId ? byId.get(current.parentTopicId) : undefined
    }
    paths.set(topic.id, names.reverse().join(' / '))
    branches.set(topic.id, branch)
  }

  function canParent(parent: TopicId, moving?: TopicId) {
    const branch = branches.get(parent)
    if (!branch || (moving && branch.includes(moving))) return false
    const height = moving ? heights.get(moving) : 1
    return height !== undefined && branch.length + height <= 3
  }

  function groupCards<T extends TopicCard>(cards: readonly T[]) {
    const all = new Map(cards.map(card => [card.id, card]))
    const groups = new Map<TopicId | 'none', T[]>()
    for (const card of all.values()) {
      const ids = new Set<TopicId | 'none'>()
      if (!card.topicIds.length) ids.add('none')
      for (const id of card.topicIds) {
        for (const ancestor of branches.get(id) ?? []) ids.add(ancestor)
      }
      for (const id of ids) {
        const group = groups.get(id)
        if (group) group.push(card)
        else groups.set(id, [card])
      }
    }
    return { all: [...all.values()], groups }
  }

  const entries = [...paths].sort(([, a], [, b]) => a.localeCompare(b, 'zh-CN'))
  return { entries, paths, canParent, groupCards }
}

export function cardTopicChanges(initial: readonly TopicId[], selected: readonly TopicId[]) {
  const addTopicIds = selected.filter(id => !initial.includes(id))
  const removeTopicIds = initial.filter(id => !selected.includes(id))
  return {
    ...(addTopicIds.length ? { addTopicIds } : {}),
    ...(removeTopicIds.length ? { removeTopicIds } : {}),
  }
}
