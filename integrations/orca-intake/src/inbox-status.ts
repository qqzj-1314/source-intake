import type { CaseRow, StatusChoice } from './case-types'

const priority = ['分配', '活动', '测试', '测试完成', '更新完成', '取消']
export const statusName = (value?: string) => value || '未知'
const statusOf = (row: CaseRow) => statusName(row.info.bosStatus)
const working = (name: string) => name === '分配' || name === '活动'

// The combined view is a shortcut, not a third BOS status. Keep new upstream
// values separate and never interpret their names as a filter command.
export function byStatus(rows: CaseRow[], filter: string) {
  if (filter !== 'all' && filter !== 'work' && !/^is:.{1,40}$/u.test(filter))
    throw Error('请选择有效的 BOS 状态。')
  const counts = new Map<string, number>()
  for (const row of rows) {
    const name = statusOf(row)
    counts.set(name, (counts.get(name) ?? 0) + 1)
  }
  const exact = filter.startsWith('is:') ? filter.slice(3) : ''
  if (exact && !counts.has(exact)) counts.set(exact, 0)
  const order = (name: string) => {
    const i = priority.indexOf(name)
    return i === -1 ? priority.length : i
  }
  const statuses: StatusChoice[] = [
    { value: 'work', label: '分配 + 活动', count: (counts.get('分配') ?? 0) + (counts.get('活动') ?? 0) },
    { value: 'all', label: '全部', count: rows.length },
    ...[...counts].sort(([a], [b]) => order(a) - order(b))
      .map(([label, count]) => ({ value: 'is:' + label, label, count })),
  ]
  const matches = filter === 'all' ? rows : rows.filter(row =>
    filter === 'work' ? working(statusOf(row)) : statusOf(row) === exact)
  return { matches, statuses }
}
