import { request } from './bridge'
import { button, checkbox, describe, el, fold, hint, input, onEnter, stamp, status, warning, type Action } from './inbox-dom'
import type { Hit, LocateHandle, LocatorView, Menu, SourceExcerpt } from './locator-types'
import type { Site } from './review-types'
import { menuEditor } from './locator-ui-menus'

type Options = {
  handle: LocateHandle; catalog: LocatorView['catalog']; site: Site; dirty: Action
  index: (action: 'locateMenus' | 'locatePick', data: { replace: boolean; menus?: Menu[] }, feedback: HTMLElement) => void
  choose: (file: string) => void
}

export function sources({ handle, catalog, site, dirty, index, choose }: Options) {
  const binding = { ...handle, catalogDigest: catalog.digest }
  const excerpt = el('div', 'lc-excerpt')
  const revision = [site.hospital, site.campus, site.version, '索引 v' + catalog.revision, stamp(catalog.at)].filter(Boolean).join(' · ')
  let navigation = 0
  function jump(file: string, line = 1, sha256?: string) {
    const meta = catalog.files.find(item => item.file === file)
    if (!meta || meta.unknownEncoding || (sha256 && sha256 !== meta.sha256)) return hint('暂无可读样本')
    const link = button('第 ' + line + ' 行', () => read(line), 'link')
    link.setAttribute('aria-label', '查看 ' + file + ' 第 ' + line + ' 行')
    const close = () => {
      ++navigation
      excerpt.replaceChildren()
      link.focus()
    }
    async function read(at: number) {
      const action = ++navigation
      excerpt.replaceChildren(status('正在定位源码…'))
      const back = button('返回依据', close, 'quiet', 'back')
      try {
        const page = await request<SourceExcerpt>('locateRead', { ...binding, file, line: at, sha256: meta!.sha256 })
        if (action !== navigation || !excerpt.isConnected) return
        if (page.file !== file || page.sha256 !== meta!.sha256) throw Error('源码版本已变化，请重新定位。')
        const viewport = el('div', 'lc-code')
        viewport.tabIndex = 0
        const source = el('div', 'lc-lines')
        for (const [offset, text] of page.lines.entries()) {
          const i = page.start + offset
          const row = el('div', 'lc-row' + (i === at ? ' lc-current' : ''))
          row.append(el('span', 'n', String(i)), el('code', '', text))
          source.append(row)
        }
        viewport.append(source)
        const nav = el('div', 'ib-line')
        nav.append(back)
        if (page.start > 1) nav.append(button('上一段', () => read(page.start - 1), 'link'))
        if (page.lines.length && page.start + page.lines.length <= page.total)
          nav.append(button('下一段', () => read(page.start + page.lines.length), 'link'))
        excerpt.replaceChildren(nav, el('code', '', file), hint(revision + ' · 只读'), viewport)
        viewport.focus({ preventScroll: true })
        ;(viewport.querySelector('.lc-current') ?? viewport).scrollIntoView?.({ block: 'center' })
      } catch (error) {
        if (action === navigation) excerpt.replaceChildren(back, warning(describe(error), () => read(at)))
      }
    }
    return link
  }

  const search = el('div', 'lc-search')
  const term = input('精确搜索源码', '', '方法、接口或具体代码')
  const hits = el('div', 'lc-hits')
  const go = button('搜索源码', runSearch, 'secondary', 'search')
  let searchNumber = 0
  async function runSearch() {
    const value = term.value.trim()
    if (!value) return term.focus()
    const action = ++searchNumber
    hits.replaceChildren(status('正在搜索本院样本…'))
    try {
      const found = await request<Hit[]>('locateSearch', { ...binding, term: value })
      if (action !== searchNumber || !hits.isConnected) return
      hits.replaceChildren(hint(found.length ? '本次返回 ' + found.length + ' 处' : '此版本样本中未找到匹配项。'))
      for (const item of found) {
        const block = el('div', 'lc-hit')
        const line = el('div', 'ib-line')
        line.append(el('code', '', item.file), jump(item.file, item.line, item.sha256))
        block.append(line, el('pre', '', item.excerpt))
        hits.append(block)
      }
    } catch (error) {
      if (action === searchNumber) hits.replaceChildren(warning(describe(error), runSearch))
    }
  }
  onEnter(term, runSearch)
  term.addEventListener('input', () => { ++searchNumber; hits.replaceChildren() })
  const tools = el('div', 'ib-line')
  tools.append(term, go)
  search.append(tools, hits)

  const panel = fold('本院样本与菜单 · ' + catalog.files.length + ' 个文件 · ' + catalog.menus.length + ' 条菜单')
  panel.dataset.locatorSection = 'samples'
  const replace = checkbox('替换当前范围的全部源码样本')
  replace.field.addEventListener('change', dirty)
  const feedback = el('div')
  const pick = button('选择本地样本', () => index('locatePick', { replace: replace.field.checked }, feedback), 'secondary', 'folder')
  panel.append(hint(revision), pick, hint('仅选择已获准的文件，读取并建立本地索引。'), feedback)
  if (catalog.files.length) {
    panel.append(replace.line)
    const listing = fold('查看已选文件')
    for (const file of catalog.files) {
      const line = el('div', 'ib-line')
      line.append(el('code', '', file.file))
      if (file.truncated || file.unknownEncoding) line.append(hint(file.unknownEncoding ? '编码未知' : '索引已截断'))
      line.append(jump(file.file, 1, file.sha256))
      if (/\.(?:csp|js|css|cls)$/i.test(file.file) && !file.unknownEncoding)
        line.append(button('用作入口', () => choose(file.file), 'link'))
      listing.append(line)
    }
    panel.append(listing)
  }
  panel.append(menuEditor(site, (menus, replace, dest) => index('locateMenus', { menus, replace }, dest), () => {
    // A response to the native picker redraws the whole index. Protect the unsaved menu.
    pick.disabled = true
    replace.field.disabled = true
    dirty()
  }))
  if (catalog.menus.length) {
    const menus = fold('已登记菜单')
    for (const menu of catalog.menus) {
      const list = [menu.enabled ? '启用' : '停用', menu.id, menu.name, menu.path,
        menu.file, menu.params || '空参数', menu.permission && '权限组 ' + menu.permission, menu.script]
      menus.append(hint(list.filter(Boolean).join(' · ')))
    }
    panel.append(menus)
  }
  return { panel, excerpt, jump, search }
}
