import { el } from './inbox-dom'
import type { Site } from './review-types'

export function sameSite(a: Site, b: Site) {
  return a.hospital === b.hospital && a.campus.trim() === b.campus.trim() && a.version.trim() === b.version.trim()
}

export function pair(...nodes: HTMLElement[]) {
  const group = el('div', 'ib-pair')
  group.append(...nodes)
  return group
}
