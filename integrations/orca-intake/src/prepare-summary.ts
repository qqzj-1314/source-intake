import { posix } from 'node:path'
import { sourceSignals } from './directory-content'
import { similarity } from './directory-evidence'
import { fold, parseSource } from './locator-graph'
import { decodeSource } from './locator-source'
import type { LocatorSource } from './locator-types'
import type { PrepStore } from './prepare-store'
import type { BatchView, ProjectSummary, StageFile } from './prepare-types'

function mainScript(entry: LocatorSource, items: StageFile[]) {
  const shared = /^(?:common\w*|jquery.*|hisui.*|hiscomponent|bootstrap.*|grid2excel)\.js$/i
  const scripts = items.filter(item => /\.js$/i.test(item.file) && !shared.test(posix.basename(item.file)))
  const refs = parseSource(entry).refs.filter(ref => !ref.issue && /\.js$/i.test(ref.reference))
  const paths = new Set(refs.map(ref => fold(posix.join(posix.dirname(entry.file), ref.reference))))
  for (const ref of refs) paths.add(fold(posix.basename(ref.reference)))
  const linked = scripts.filter(item => paths.has(fold(item.file)))
  const choices = (linked.length ? linked : scripts).map(item => ({
    item, score: similarity(entry.file, item.file),
  })).sort((a,b) => b.score - a.score)
  const best = choices[0]
  if (!best || best.score === choices[1]?.score) return
  if (linked.length === 1 || best.score >= .45) return best.item
}

function mainMethod(source: LocatorSource, items: StageFile[]) {
  const classes = new Set(items.filter(item => /\.cls$/i.test(item.file)).map(item => {
    const file = posix.basename(item.file)
    if (file.slice(0, -4).includes('.') || !item.target) return fold(file)
    return fold(item.target.replace(/^backend\//, '').replaceAll('/', '.'))
  }))
  const calls = sourceSignals(source.file, source.text).traces.filter(t => t.kind === 'method' && t.method)
  const imported = calls.filter(t => classes.has(fold(t.file)))
  const candidates = imported.length ? imported : calls
  const related = candidates.filter(t => similarity(source.file, t.file) >= .62)
  const methods = related.length ? related : candidates
  // Prefer the main list over lookup and detail calls. Leave competing matches blank.
  const lists = methods.filter(t => /list|query|search|^find|^get.*data$/i.test(t.method!) &&
    !/detail|export|combo|dict|lookup|option/i.test(t.method!))
  const call = methods.length === 1 ? methods[0] : lists.length === 1 ? lists[0] : undefined
  if (call) return call.file.slice(0, -4) + '.' + call.method
}

// Derive display hints from saved originals, including pre-upgrade imports. References
// can only match existing receipts and are never used as paths to read or fetch.
export async function projectSummary(batches: BatchView[], store: Pick<PrepStore, 'raw'>): Promise<ProjectSummary | undefined> {
  const current = batches[0]
  const active = batches.filter(b => b.canOpen && !b.stale && b.kind === current.kind && b.planId === current.planId)
  const files = active.flatMap(b => b.items.filter(i => i.state === 'written' || i.state === 'identical')
    .map(item => ({ batch: b.id, item })))
  const entries = active.map(b => {
    const item = b.items.find(i => i.file === b.entry && (i.state === 'written' || i.state === 'identical'))
    return item && { batch: b.id, item }
  })
  // An extra script or class imported later should not replace the page's entry.
  const first = entries.find(f => f && /\.csp$/i.test(f.item.file)) ??
    entries.find(f => f && /\.js$/i.test(f.item.file)) ?? entries[0]
  if (!first) return
  const summary: ProjectSummary = {batch: first.batch, entry: first.item.file}
  if (!/\.(csp|js)$/i.test(summary.entry)) return summary
  const items = [...new Map(files.map(({item}) => [fold(item.file), item])).values()]
  const read = async (item: StageFile) => {
    const [raw] = await store.raw([item])
    return decodeSource(item.file, raw.data)
  }
  try {
    const entry = await read(first.item)
    const script = /\.js$/i.test(entry.file) ? first.item : mainScript(entry, items)
    if (script) summary.script = script.file
    const source = script && script !== first.item ? await read(script) : entry
    summary.method = mainMethod(source, items)
  } catch {
    // A failed preview must not hide the batch, its recovery actions or the real read error in the viewer.
  }
  return summary
}
