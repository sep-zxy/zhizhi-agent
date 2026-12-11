export function playWorkspaceEntry(workspace: HTMLElement) {
  const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)')
  const [navigation] = performance.getEntriesByType('navigation')
  const type = navigation && 'type' in navigation ? navigation.type : 'navigate'
  if (reducedMotion.matches || type === 'back_forward') return

  const root = workspace.closest<HTMLElement>('#root')
  const brand = root?.querySelector<HTMLImageElement>('.brand .logo')
  if (!root || !brand) return

  const target = brand.getBoundingClientRect()
  const x = root.clientWidth / 2 - target.left - target.width / 2
  const y = window.innerHeight / 2 - target.top - target.height / 2
  brand.style.setProperty('--entry-x', x + 'px')
  brand.style.setProperty('--entry-y', y + 'px')
  // Match the 64px loading mark in index.html before moving into the header.
  brand.style.setProperty('--entry-scale', String(64 / target.width))

  // The reading face and its flip control enter as one card.
  const reading = workspace.querySelector<HTMLElement>('.card-stack:has(.reading-face)')
  const cards = reading ? [reading] : Array.from(workspace.querySelectorAll<HTMLElement>('.glass'))
    .filter(card => card.getClientRects().length > 0 && !card.parentElement?.closest('.glass'))
  cards.forEach((card, index) => {
    card.dataset.entryCard = ''
    card.style.setProperty('--entry-order', String(Math.min(index, 3)))
  })
  root.dataset.entry = type === 'reload' ? 'reload' : 'open'

  const listeners = new AbortController()
  const finish = () => {
    if (listeners.signal.aborted) return
    listeners.abort()
    root.removeAttribute('data-entry')
    brand.style.removeProperty('--entry-x')
    brand.style.removeProperty('--entry-y')
    brand.style.removeProperty('--entry-scale')
    for (const card of cards) {
      card.removeAttribute('data-entry-card')
      card.style.removeProperty('--entry-order')
    }
  }
  const options = { signal: listeners.signal, capture: true }
  window.addEventListener('pointerdown', finish, options)
  window.addEventListener('keydown', finish, options)
  window.addEventListener('resize', finish, options)
  window.addEventListener('pagehide', finish, options)
  reducedMotion.addEventListener('change', finish, options)

  const animations = root.getAnimations({ subtree: true })
    .filter(animation => animation instanceof CSSAnimation && animation.animationName.startsWith('workspace-entry-'))
  void Promise.allSettled(animations.map(animation => animation.finished)).then(finish)
  return finish
}
