import { Crepe } from '@milkdown/crepe'
import { insert, callCommand } from '@milkdown/kit/utils'
import {
  wrapInHeadingCommand,
  turnIntoTextCommand,
  wrapInBlockquoteCommand,
  wrapInBulletListCommand,
  wrapInOrderedListCommand,
  createCodeBlockCommand,
  insertHrCommand,
  toggleStrongCommand,
  toggleEmphasisCommand,
  toggleInlineCodeCommand
} from '@milkdown/kit/preset/commonmark'
// 和 Crepe 工具栏用的是同一个命令：插入链接后会直接弹出地址输入框
import { toggleLinkCommand } from '@milkdown/kit/component/link-tooltip'
import { toggleStrikethroughCommand, insertTableCommand } from '@milkdown/kit/preset/gfm'
import { editorViewCtx, parserCtx } from '@milkdown/kit/core'
import type { Node as ProseNode } from '@milkdown/kit/prose/model'
import { Transform } from '@milkdown/kit/prose/transform'
import type { EditorView } from '@milkdown/kit/prose/view'
import '@milkdown/crepe/theme/common/style.css'
import lightTheme from '@milkdown/crepe/theme/frame.css?url'
import darkTheme from '@milkdown/crepe/theme/frame-dark.css?url'
import './style.css'
import './typora.css'
import './themes.css'
import { normalizeMd } from '../../shared/markdown'
import type { FolderSearchHit } from '../../shared/folder-search'

type TreeNode = { name: string; path: string; children?: TreeNode[] }
type Tab = {
  id: number; path: string | null; saved: string; content: string; fresh: boolean; scroll: number
  diskRevision: string | null; savedAt: number; saveProblem: 'conflict' | 'failed' | null; holdAutoSave: boolean
}

const api = window.api
const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T
const mainEl = $('main')
const editorEl = $('editor')
const sourceEl = $<HTMLTextAreaElement>('source')
const treeEl = $('tree')
const outlineEl = $('outline')
const tabbarEl = $('tabbar')

let tabSeq = 0
const tabs: Tab[] = []
let active!: Tab
let folder: string | null = null
let sourceMode = false
let crepe: Crepe | null = null
let editorOwner: Tab | null = null
let editorUpdate = Promise.resolve()

const basename = (p: string) => p.split(/[\\/]/).pop() ?? p
const dirname = (p: string) => p.replace(/[\\/][^\\/]*$/, '')
const pathKey = (p: string) => p.replace(/\\/g, '/').toLowerCase()

// ---------- 主题 ----------
// 与 Typora 内置主题同名同序：Github / Newsprint / Night / Pixyll / Whitey
const THEMES = ['github', 'newsprint', 'night', 'pixyll', 'whitey'] as const
type ThemeId = (typeof THEMES)[number]
const isTheme = (v: string | null): v is ThemeId => THEMES.includes(v as ThemeId)

async function applyTheme(theme: ThemeId) {
  document.body.classList.toggle('dark', theme === 'night')
  for (const t of THEMES) document.body.classList.toggle(`theme-${t}`, t === theme)
  $<HTMLLinkElement>('theme-css').href = theme === 'night' ? darkTheme : lightTheme
  localStorage.setItem('theme', theme)
  api.setTheme(theme)
}
const savedTheme = localStorage.getItem('theme')
// 兼容旧版本只存 light/dark 的情况
applyTheme(isTheme(savedTheme) ? savedTheme : savedTheme === 'dark' ? 'night' : 'github')

// ---------- 图片路径：相对路径 -> localfile:// ----------
function resolveImage(url: string): string {
  if (!url || /^(https?:|data:|blob:|localfile:)/i.test(url)) return url
  let abs: string
  if (/^file:/i.test(url)) return 'localfile://local/' + decodeURI(url.replace(/^file:\/+/i, ''))
  if (/^[a-zA-Z]:[\\/]/.test(url) || url.startsWith('\\\\')) abs = url
  else if (active.path) {
    const dir = dirname(active.path).replace(/\\/g, '/').split('/').map(encodeURIComponent).join('/')
    return new URL(url, `localfile://local/${dir}/`).href
  } else return url
  return 'localfile://local/' + abs.replace(/\\/g, '/').split('/').map(encodeURIComponent).join('/')
}

// 编辑器里开头若还有空段落（且后面还有内容），删掉
function dropLeadingEmpty() {
  crepe?.editor.action((ctx) => {
    const view = ctx.get(editorViewCtx)
    const { doc } = view.state
    let end = 0
    for (let i = 0; i < doc.childCount - 1; i++) {
      const n = doc.child(i)
      let blank = n.type.name === 'paragraph' && n.textContent.replace(/[\s\uFEFF\u200B-\u200D\u00A0]/g, '') === ''
      n.forEach((c) => {
        if (!c.isText && c.type.name !== 'hardbreak') blank = false
      })
      if (!blank) break
      end += n.nodeSize
    }
    if (end > 0) view.dispatch(view.state.tr.delete(0, end).setMeta('addToHistory', false))
  })
}

// ---------- 编辑器内的中文文案（斜杠菜单 / 块菜单） ----------
const ZH_BLOCK = {
  textGroup: {
    label: '文本',
    text: { label: '正文' },
    h1: { label: '一级标题' },
    h2: { label: '二级标题' },
    h3: { label: '三级标题' },
    h4: { label: '四级标题' },
    h5: { label: '五级标题' },
    h6: { label: '六级标题' },
    quote: { label: '引用' },
    divider: { label: '分割线' }
  },
  listGroup: {
    label: '列表',
    bulletList: { label: '无序列表' },
    orderedList: { label: '有序列表' },
    taskList: { label: '任务列表' }
  },
  advancedGroup: {
    label: '高级',
    image: { label: '图片' },
    codeBlock: { label: '代码块' },
    table: { label: '表格' },
    math: { label: '公式' }
  }
}

// ---------- 段落 / 格式菜单 ----------
function currentHeadingLevel(): number {
  let level = 0
  crepe?.editor.action((ctx) => {
    const { $from } = ctx.get(editorViewCtx).state.selection
    const n = $from.parent
    level = n.type.name === 'heading' ? (n.attrs.level as number) : 0
  })
  return level
}

// 源码模式下：给选中文字两边加标记
function wrapSource(before: string, after = before) {
  const { selectionStart: a, selectionEnd: b, value } = sourceEl
  editSourceRange(before + value.slice(a, b) + after, a, b, 'select')
}

function format(cmd: string) {
  if (sourceMode) {
    const m: Record<string, [string, string?]> = { bold: ['**'], italic: ['*'], code: ['`'], strike: ['~~'], link: ['[', '](https://)'] }
    if (m[cmd]) wrapSource(...(m[cmd] as [string, string?]))
    return
  }
  if (!crepe) return
  const run = (key: any, payload?: unknown) => crepe!.editor.action(callCommand(key, payload))
  const h = /^h([1-6])$/.exec(cmd)
  if (h) return run(wrapInHeadingCommand.key, Number(h[1]))
  switch (cmd) {
    case 'paragraph': return run(turnIntoTextCommand.key)
    case 'heading-up': {
      const l = currentHeadingLevel()
      return l === 0 ? run(wrapInHeadingCommand.key, 6) : l > 1 ? run(wrapInHeadingCommand.key, l - 1) : undefined
    }
    case 'heading-down': {
      const l = currentHeadingLevel()
      return l === 6 ? run(turnIntoTextCommand.key) : l > 0 ? run(wrapInHeadingCommand.key, l + 1) : undefined
    }
    case 'table': return run(insertTableCommand.key, { row: 3, col: 3 })
    case 'code-block': return run(createCodeBlockCommand.key)
    case 'math': return run(createCodeBlockCommand.key, 'LaTeX')
    case 'quote': return run(wrapInBlockquoteCommand.key)
    case 'ordered-list': return run(wrapInOrderedListCommand.key)
    case 'bullet-list': return run(wrapInBulletListCommand.key)
    case 'task-list': {
      run(wrapInBulletListCommand.key)
      crepe.editor.action((ctx) => {
        const view = ctx.get(editorViewCtx)
        const { $from } = view.state.selection
        for (let d = $from.depth; d > 0; d--) {
          const n = $from.node(d)
          if (n.type.name === 'list_item') {
            view.dispatch(view.state.tr.setNodeMarkup($from.before(d), undefined, { ...n.attrs, checked: false }))
            break
          }
        }
      })
      return
    }
    case 'hr': return run(insertHrCommand.key)
    case 'bold': return run(toggleStrongCommand.key)
    case 'italic': return run(toggleEmphasisCommand.key)
    case 'code': return run(toggleInlineCodeCommand.key)
    case 'strike': return run(toggleStrikethroughCommand.key)
    case 'link': return run(toggleLinkCommand.key)
  }
}

// ---------- 编辑器 ----------
let outlineTimer = 0
async function mountEditor(markdown: string) {
  const owner = active
  editorOwner = null
  await crepe?.destroy()
  editorEl.innerHTML = ''
  crepe = new Crepe({
    root: editorEl,
    defaultValue: markdown,
    // 关掉选中文字时浮出的格式工具条（B/I/删除线/行内代码/公式/链接），格式化统一走顶部菜单；
    // 同时关掉空文档的占位提示，空白就是空白
    features: {
      [Crepe.Feature.Toolbar]: false,
      [Crepe.Feature.Placeholder]: false
    },
    featureConfigs: {
      [Crepe.Feature.ImageBlock]: {
        proxyDomURL: resolveImage,
        onUpload: uploadImage,
        inlineUploadButton: '上传',
        inlineUploadPlaceholderText: '或粘贴图片链接',
        inlineConfirmButton: '确定',
        blockUploadButton: '上传图片',
        blockUploadPlaceholderText: '或粘贴图片链接',
        blockConfirmButton: '确定',
        blockCaptionPlaceholderText: '图片说明'
      },
      [Crepe.Feature.BlockEdit]: ZH_BLOCK as any,
      [Crepe.Feature.CodeMirror]: {
        searchPlaceholder: '搜索语言',
        noResultText: '没有结果',
        copyText: '复制',
        previewToggleText: (previewOnly: boolean) => (previewOnly ? '编辑' : '隐藏')
      },
      [Crepe.Feature.LinkTooltip]: { inputPlaceholder: '粘贴链接…' },
      [Crepe.Feature.Latex]: { inlineEditConfirm: '确定' }
    }
  })
  crepe.on((l) => {
    l.markdownUpdated((_ctx, md) => {
      if (editorOwner !== owner || active !== owner || sourceMode) return
      owner.content = md
      refreshUI()
      clearTimeout(outlineTimer)
      outlineTimer = window.setTimeout(renderOutline, 300)
      onContentChanged()
    })
  })
  await crepe.create()
  editorOwner = owner
  dropLeadingEmpty()
  owner.content = crepe.getMarkdown()
  renderOutline()
}

const currentMarkdown = () => sourceMode ? sourceEl.value : (editorOwner === active ? crepe?.getMarkdown() : undefined) ?? active.content
const tabMarkdown = (t: Tab) => t === active ? currentMarkdown() : t.content
const tabDirty = (t: Tab) => tabMarkdown(t) !== t.saved

function updateEditor(run: () => Promise<void>) {
  const pending = editorUpdate.then(run)
  editorUpdate = pending.catch(() => {})
  return pending
}

function showTab(t: Tab) {
  return updateEditor(() => activateTab(t))
}

async function activateTab(t: Tab, restoreScroll = true) {
  if (!tabs.includes(t)) return
  highlightStore()?.delete(HL_FOLDER)
  if (active && active !== t && tabs.includes(active)) {
    const content = currentMarkdown()
    if (content !== active.content) {
      active.content = content
      scheduleAutoSave(active)
      scheduleSession()
    }
    active.scroll = sourceMode ? sourceEl.scrollTop : mainEl.scrollTop
  }
  active = t
  if (sourceMode) {
    sourceEl.value = t.content
    renderOutline()
  } else {
    await mountEditor(t.content)
  }
  if (t.fresh) {
    t.saved = currentMarkdown() // 以编辑器规范化后的内容为基准，避免一打开就显示“已修改”
    t.fresh = false
  }
  if (restoreScroll) requestAnimationFrame(() => {
    if (active !== t) return
    if (sourceMode) sourceEl.scrollTop = t.scroll
    else mainEl.scrollTop = t.scroll
  })
  refreshUI()
  updateSaveHint()
  if (!findbar.hidden) runFind(true, false)
  highlightActive()
}

function refreshUI() {
  const name = active.path ? basename(active.path) : '未命名'
  api.setTitle(`${tabDirty(active) ? '● ' : ''}${name} - Inkmd`)
  $('status-path').textContent = active.path ?? '未命名'
  $('status-info').textContent = `${currentMarkdown().replace(/\s/g, '').length} 字`
  renderTabs()
}

// ---------- 标签页 ----------
function renderTabs() {
  tabbarEl.innerHTML = ''
  for (const t of tabs) {
    const el = document.createElement('div')
    el.className = 'tab' + (t === active ? ' on' : '')
    el.title = t.path ?? '未命名'
    const name = document.createElement('span')
    name.textContent = (t.path ? basename(t.path) : '未命名')
    const close = document.createElement('span')
    close.className = 'close'
    close.textContent = tabDirty(t) ? '●' : '×'
    close.onclick = (e) => {
      e.stopPropagation()
      closeTab(t)
    }
    el.append(name, close)
    el.onclick = () => t !== active && showTab(t)
    el.onauxclick = (e) => e.button === 1 && closeTab(t)
    tabbarEl.appendChild(el)
  }
  // 和 Typora 一样：只有一个文件时不显示标签栏
  tabbarEl.classList.toggle('single', tabs.length <= 1)
}

function newTab(init: Partial<Tab> = {}): Tab {
  const t: Tab = {
    id: ++tabSeq, path: null, saved: '', content: '', fresh: true, scroll: 0,
    diskRevision: null, savedAt: 0, saveProblem: null, holdAutoSave: false, ...init
  }
  tabs.push(t)
  return t
}

async function closeTab(t: Tab) {
  cancelAutoSave(t)
  await saving.get(t)
  if (!tabs.includes(t)) return
  if (t !== active) await showTab(t)
  if (!(await confirmLeave(t))) {
    scheduleAutoSave(t)
    return
  }
  cancelAutoSave(t)
  const i = tabs.indexOf(t)
  tabs.splice(i, 1)
  if (!tabs.length) newTab()
  await syncWatch()
  scheduleSession()
  active = undefined as unknown as Tab
  await showTab(tabs[Math.min(i, tabs.length - 1)])
}

async function syncWatch() {
  await api.watch(tabs.filter((t) => t.path).map((t) => t.path!))
}

// ---------- 文件操作 ----------
async function confirmLeave(t: Tab): Promise<boolean> {
  if (!tabDirty(t)) return true
  const r = await api.confirmDiscard()
  if (r === 'cancel') return false
  if (r === 'save') return await save(t)
  return true
}

async function openPath(p: string) {
  const existing = tabs.find((t) => t.path && pathKey(t.path) === pathKey(p))
  if (existing) return showTab(existing)
  const doc = await api.readFile(p).catch(() => null)
  if (!doc) {
    alert(`无法打开「${basename(p)}」，文件不存在或无法读取。`)
    return
  }
  await showTab(tabForOpenedFile(p, normalizeMd(doc.content), doc.revision))
  await syncWatch()
}

function tabForOpenedFile(p: string, text: string, revision: string) {
  // 当前是没改动过的空白/欢迎页，就直接替换掉
  const reuse = !active.path && !tabDirty(active) && (active.content.trim() === '' || active.content === active.saved)
  const state = { path: p, saved: text, content: text, diskRevision: revision, fresh: true, scroll: 0 }
  return reuse ? Object.assign(active, state) : newTab(state)
}

async function save(t = active): Promise<boolean> {
  if (!t.path) return saveAs(t)
  if (t.saveProblem !== 'conflict' && await queueSave(t)) return true
  if (t.saveProblem === 'conflict' && confirm(`「${basename(t.path)}」的磁盘版本已变化。要把当前编辑稿另存为新文件吗？`)) {
    return saveAs(t)
  }
  return false
}

async function saveAs(t = active): Promise<boolean> {
  const p = await api.saveAsDialog(t.path ?? undefined)
  if (!p) return false
  if (tabs.some((other) => other !== t && other.path && pathKey(other.path) === pathKey(p))) {
    alert('目标文件已在另一个标签打开，请选择其他文件。')
    return false
  }
  const samePath = t.path !== null && pathKey(t.path) === pathKey(p)
  if (samePath && t.saveProblem === 'conflict') {
    alert('请选择其他文件名，避免覆盖磁盘上的版本。')
    return false
  }
  try {
    const target = samePath ? undefined : { path: p, revision: (await api.readFile(p))?.revision ?? null }
    if (!(await queueSave(t, false, target))) return false
  } catch {
    alert('无法读取目标文件，请选择其他位置。')
    return false
  }
  await syncWatch()
  if (folder) loadFolder(folder)
  highlightActive()
  return true
}

async function exportDoc(kind: 'html' | 'pdf') {
  $('status-info').textContent = `正在导出 ${kind.toUpperCase()}…`
  try {
    const result = await api.exportDoc(kind, currentMarkdown(), active.path)
    refreshUI()
    if (result && result.missing) $('status-info').textContent = `已导出，${result.missing} 张本地图片无法嵌入`
  } catch {
    $('status-info').textContent = '导出失败，请检查保存位置后重试。'
  }
}

// ---------- 粘贴 / 拖入图片 ----------
const IMG_EXT: Record<string, string> = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp', 'image/svg+xml': 'svg' }

async function uploadImage(file: File): Promise<string> {
  const owner = active
  if (!owner.path) {
    alert('请先保存文档，图片会存到文档同级的 assets 文件夹。')
    if (!(await saveAs(owner))) return ''
  }
  const ext = IMG_EXT[file.type] ?? (file.name.split('.').pop() || 'png')
  return api.saveImage(owner.path!, await file.arrayBuffer(), ext)
}

function insertImages(files: File[]) {
  const owner = active
  const inSource = sourceMode
  return updateEditor(async () => {
    for (const file of files) {
      if (active !== owner || !tabs.includes(owner) || sourceMode !== inSource) return
      const rel = await uploadImage(file)
      if (!rel || active !== owner || !tabs.includes(owner)) return
      if (inSource) editSourceRange(`![](${rel})`)
      else crepe?.editor.action(insert(`![](${rel})`))
    }
    refreshUI()
  })
}

function imageFiles(dt: DataTransfer | null): File[] {
  return Array.from(dt?.files ?? []).filter((f) => f.type.startsWith('image/'))
}

for (const el of [editorEl, sourceEl]) {
  el.addEventListener(
    'paste',
    (e) => {
      const imgs = imageFiles(e.clipboardData)
      if (!imgs.length) return
      e.preventDefault()
      e.stopImmediatePropagation()
      insertImages(imgs)
    },
    true
  )
}

// ---------- 源码模式 ----------
function toggleSource() {
  return updateEditor(switchSourceMode)
}

async function switchSourceMode(markdown?: string) {
  highlightStore()?.delete(HL_FOLDER)
  if (sourceMode) {
    const owner = active
    const wasClean = sourceEl.value === owner.saved
    owner.content = sourceEl.value
    sourceMode = false
    document.body.classList.remove('source-mode')
    sourceEl.hidden = true
    editorEl.hidden = false
    await mountEditor(owner.content)
    if (wasClean && editorOwner === owner) owner.saved = owner.content
  } else {
    sourceEl.value = markdown ?? currentMarkdown()
    sourceMode = true
    document.body.classList.add('source-mode')
    editorEl.hidden = true
    sourceEl.hidden = false
    sourceEl.focus()
    renderOutline()
  }
  refreshUI()
  if (!findbar.hidden) runFind(true, false)
}
sourceEl.addEventListener('input', () => {
  active.content = sourceEl.value
  refreshUI()
  clearTimeout(outlineTimer)
  outlineTimer = window.setTimeout(renderOutline, 300)
  onContentChanged()
})
function editSourceRange(text: string, from = sourceEl.selectionStart, to = sourceEl.selectionEnd, mode: SelectionMode = 'end') {
  sourceEl.setRangeText(text, from, to, mode)
  sourceEl.dispatchEvent(new Event('input'))
}

sourceEl.addEventListener('keydown', (e) => {
  if (e.key === 'Tab') {
    e.preventDefault()
    editSourceRange('  ')
  }
})

// ---------- 大纲 ----------
const outlineSearchInput = $<HTMLInputElement>('outline-search-input')
outlineSearchInput.oninput = renderOutline

function renderOutline() {
  outlineEl.innerHTML = ''
  type H = { level: number; text: string; go: () => void }
  const heads: H[] = []
  if (sourceMode) {
    const lines = sourceEl.value.split('\n')
    let inCode = false
    lines.forEach((line, i) => {
      if (/^\s*(```|~~~)/.test(line)) inCode = !inCode
      const m = !inCode && /^(#{1,6})\s+(.+)$/.exec(line)
      if (m)
        heads.push({
          level: m[1].length,
          text: m[2].replace(/[*_`]/g, ''),
          go: () => {
            const pos = lines.slice(0, i).join('\n').length + (i ? 1 : 0)
            sourceEl.focus()
            sourceEl.setSelectionRange(pos, pos)
            sourceEl.scrollTop = (i / lines.length) * sourceEl.scrollHeight - 40
          }
        })
    })
  } else {
    editorEl.querySelectorAll<HTMLElement>('.ProseMirror h1,.ProseMirror h2,.ProseMirror h3,.ProseMirror h4,.ProseMirror h5,.ProseMirror h6').forEach((h) =>
      heads.push({ level: Number(h.tagName[1]), text: h.textContent ?? '', go: () => h.scrollIntoView({ behavior: 'smooth', block: 'start' }) })
    )
  }
  hasOutlineHeadings = heads.length > 0
  if (!hasOutlineHeadings) {
    outlineSearch.hidden = true
    outlineSearchInput.value = ''
  }
  if (sidePanel === 'outline') updateSideSearchButton()
  if (!heads.length) {
    outlineEl.innerHTML = '<div class="empty">没有标题</div>'
    return
  }
  const min = Math.min(...heads.map((h) => h.level))
  const query = outlineSearchInput.value.trim().toLowerCase()
  for (const h of heads) {
    if (!h.text.toLowerCase().includes(query)) continue
    const el = document.createElement('div')
    el.className = 'node heading h' + (h.level - min + 1)
    el.style.paddingLeft = `${16 + (h.level - min) * 14}px`
    el.textContent = h.text
    el.onclick = h.go
    outlineEl.appendChild(el)
  }
  if (!outlineEl.childElementCount) outlineEl.innerHTML = '<div class="empty">没有匹配的标题</div>'
}

type SidePanel = 'files' | 'outline'
type FileSearchMode = 'name' | 'content'
const panels: SidePanel[] = ['files', 'outline']
const sideSearchButton = $<HTMLButtonElement>('btn-side-search')
const folderSearchForm = $<HTMLFormElement>('folder-search-form')
const outlineSearch = $('outline-search')
const folderSearchMode = $<HTMLSelectElement>('folder-search-mode')
const folderSearchInput = $<HTMLInputElement>('folder-search-input')
const folderSearchResults = $('folder-search-results')
const folderSearchStatus = $('folder-search-status')
const fileSearchQueries = { name: '', content: '' }
let fileSearchMode: FileSearchMode = 'name'
let folderSearchRequest = 0
let sidePanel: SidePanel = 'files'
let hasOutlineHeadings = false

function updateSideSearchButton() {
  const files = sidePanel === 'files'
  const search = files ? folderSearchForm : outlineSearch
  const open = !search.hidden
  const label = open ? '关闭侧栏搜索' : files ? '搜索文件' : '筛选标题'
  sideSearchButton.hidden = !open && !(files ? folderTree.length > 0 : hasOutlineHeadings)
  sideSearchButton.title = label
  sideSearchButton.setAttribute('aria-label', label)
  sideSearchButton.setAttribute('aria-expanded', String(open))
  sideSearchButton.setAttribute('aria-controls', search.id)
}

function closeSideSearch() {
  if (sidePanel === 'files' && !folderSearchForm.hidden) {
    folderSearchForm.hidden = true
    setFileSearchMode('name')
    folderSearchInput.value = fileSearchQueries.name = fileSearchQueries.content = ''
    resetFolderSearch()
    if (folder) refreshTree()
  } else if (sidePanel === 'outline' && !outlineSearch.hidden) {
    outlineSearch.hidden = true
    outlineSearchInput.value = ''
    renderOutline()
  }
  updateSideSearchButton()
}

function openFileSearch(mode: FileSearchMode) {
  showPanel('files')
  setFileSearchMode(mode)
  folderSearchForm.hidden = false
  updateSideSearchButton()
  folderSearchInput.focus()
}

function showPanel(name: SidePanel) {
  document.body.classList.remove('no-sidebar')
  if (sidePanel !== name) closeSideSearch()
  sidePanel = name
  for (const panel of panels) $(`panel-${panel}`).hidden = name !== panel
  document.querySelectorAll<HTMLButtonElement>('#side-tabs [data-panel]').forEach((button) => {
    const selected = button.dataset.panel === name
    button.classList.toggle('on', selected)
    button.setAttribute('aria-pressed', String(selected))
  })
  updateSideSearchButton()
  localStorage.setItem('panel', name)
}
for (const panel of panels) {
  document.querySelector<HTMLButtonElement>(`#side-tabs [data-panel="${panel}"]`)!.onclick = () => showPanel(panel)
}
sideSearchButton.onclick = () => {
  const search = sidePanel === 'files' ? folderSearchForm : outlineSearch
  if (!search.hidden) {
    closeSideSearch()
  } else if (sidePanel === 'files') {
    openFileSearch('name')
  } else {
    outlineSearch.hidden = false
    updateSideSearchButton()
    outlineSearchInput.focus()
  }
}
for (const search of [folderSearchForm, outlineSearch, sideSearchButton]) {
  search.addEventListener('keydown', (event) => {
    const activeSearch = sidePanel === 'files' ? folderSearchForm : outlineSearch
    if (event.key !== 'Escape' || activeSearch.hidden) return
    event.preventDefault()
    event.stopPropagation()
    closeSideSearch()
    const fallback = document.querySelector<HTMLButtonElement>('#side-tabs [data-panel].on')
    if (sideSearchButton.hidden) fallback?.focus()
    else sideSearchButton.focus()
  })
}

function setFileSearchMode(mode: FileSearchMode) {
  if (fileSearchMode === mode) return
  fileSearchQueries[fileSearchMode] = folderSearchInput.value
  fileSearchMode = mode
  const content = mode === 'content'
  const label = content ? '搜索正文' : '筛选文件名'
  folderSearchMode.value = mode
  folderSearchInput.value = fileSearchQueries[mode]
  folderSearchInput.maxLength = content ? 200 : 255
  folderSearchInput.placeholder = label
  folderSearchInput.setAttribute('aria-label', label)
  $('folder-search-submit').hidden = !content
  $('folder-search-content').hidden = !content
  treeEl.hidden = content
}

folderSearchMode.onchange = () => setFileSearchMode(folderSearchMode.value === 'content' ? 'content' : 'name')
folderSearchInput.oninput = () => {
  fileSearchQueries[fileSearchMode] = folderSearchInput.value
  if (fileSearchMode === 'content') return resetFolderSearch()
  if (folder) refreshTree()
}

function resetFolderSearch() {
  highlightStore()?.delete(HL_FOLDER)
  folderSearchRequest++
  folderSearchResults.replaceChildren()
  folderSearchStatus.textContent = folder ? '输入关键词后按回车。' : '请先打开要搜索的文件夹。'
}

folderSearchForm.onsubmit = async (event) => {
  event.preventDefault()
  if (fileSearchMode !== 'content') return
  const request = ++folderSearchRequest
  const query = folderSearchInput.value.trim()
  highlightStore()?.delete(HL_FOLDER)
  folderSearchResults.replaceChildren()
  if (!folder || !query) {
    resetFolderSearch()
    return
  }
  folderSearchStatus.textContent = '正在搜索…'
  try {
    const { hits, limited, skipped } = await api.searchFolder(folder, query)
    if (request !== folderSearchRequest) return
    const count = limited ? `仅显示前 ${hits.length} 个命中` : hits.length ? `${hits.length} 个命中` : '未找到匹配内容'
    folderSearchStatus.textContent = count + (skipped ? `，跳过 ${skipped} 个无法读取的项目` : '')
    for (const hit of hits) {
      const item = document.createElement('li')
      const button = document.createElement('button')
      const label = document.createElement('span')
      const preview = document.createElement('span')
      const mark = document.createElement('mark')
      label.className = 'search-path'
      label.textContent = `${hit.relativePath} · 第 ${hit.line} 行`
      button.title = label.textContent
      preview.className = 'search-preview'
      mark.textContent = hit.match
      preview.append((hit.previousText ? '…' : '') + hit.before, mark, hit.after + (hit.followingText ? '…' : ''))
      button.append(label, preview)
      button.onclick = () => { void revealFolderHit(hit, request) }
      item.appendChild(button)
      folderSearchResults.appendChild(item)
    }
  } catch {
    if (request === folderSearchRequest) folderSearchStatus.textContent = '无法搜索该文件夹。'
  }
}

function hitStillMatches(text: string, hit: FolderSearchHit) {
  return text.slice(hit.offset - hit.before.length, hit.offset + hit.match.length + hit.after.length) ===
    hit.before + hit.match + hit.after
}

async function revealFolderHit(hit: FolderSearchHit, request: number) {
  try {
    await updateEditor(async () => {
      if (request !== folderSearchRequest) return
      const doc = await api.readFile(hit.path).catch(() => null)
      if (request !== folderSearchRequest) return
      const existing = tabs.find(t => t.path && pathKey(t.path) === pathKey(hit.path))
      const dirty = existing && tabDirty(existing)
      const text = dirty ? tabMarkdown(existing) : normalizeMd(doc?.content ?? '')
      if (!doc || doc.revision !== hit.revision || (dirty && !hitStillMatches(text, hit))) {
        folderSearchStatus.textContent = dirty ? '编辑稿已变化，请保存后重新搜索。' : '文件内容已变化，请重新搜索。'
        return
      }
      const reuseEditor = existing === active && (dirty || existing.diskRevision === doc.revision)
      const target = existing ?? tabForOpenedFile(hit.path, text, doc.revision)
      if (!reuseEditor) {
        if (existing && !dirty) {
          Object.assign(target, { saved: text, content: text, diskRevision: doc.revision, saveProblem: null, fresh: true })
        }
        await activateTab(target, false)
      }
      if (request === folderSearchRequest && active === target) {
        const range = { from: hit.offset, to: hit.offset + hit.match.length }
        if (sourceMode || !revealVisualFolderHit(text, range)) {
          // 链接地址和格式标记在正文中可能不可见，按原始源码偏移定位。
          if (!dirty) target.saved = text
          target.content = text
          if (!sourceMode) await switchSourceMode(text)
          else if (sourceEl.value !== text) {
            sourceEl.value = text
            renderOutline()
            if (!findbar.hidden) runFind(true, false)
          }
          revealSourceRange(range.from, range.to)
        }
      }
      if (!reuseEditor) await syncWatch()
    })
  } catch {
    if (request === folderSearchRequest) folderSearchStatus.textContent = '无法打开搜索结果。'
  }
}

function revealVisualFolderHit(markdown: string, hit: Hit) {
  return crepe?.editor.action((ctx) => {
    const view = ctx.get(editorViewCtx)
    const store = highlightStore()
    if (!store) return false
    // 只标记源码中选中的这一处。移除临时标记后的文档必须与当前编辑器完全一致。
    const marker = `\uE000${crypto.randomUUID()}\uE001`
    const matchedText = markdown.slice(hit.from, hit.to)
    const marked = markdown.slice(0, hit.from) + marker + matchedText + marker + markdown.slice(hit.to)
    try {
      const parsed = ctx.get(parserCtx)(marked)
      const markedHits = findVisualHits(parsed, marker + matchedText + marker)
      if (markedHits.length !== 1) return false
      const [match] = markedHits
      const to = match.to - marker.length
      const clean = new Transform(parsed).delete(to, match.to).delete(match.from, match.from + marker.length).doc
      if (!sameVisualDocument(clean, view.state.doc)) return false
      const range = visualRange(view, { from: match.from, to: to - marker.length })
      if (range.toString() !== matchedText || !scrollToVisualRange(range)) return false
      store.set(HL_FOLDER, new Highlight(range))
      return true
    } catch {
      return false
    }
  }) ?? false
}

function sameVisualDocument(parsed: ProseNode, live: ProseNode): boolean {
  if (parsed.eq(live)) return true
  // 标题锚点由编辑器在解析后生成，不影响正文位置。
  const attrs = parsed.type.name === 'heading' ? { ...live.attrs, id: parsed.attrs.id } : live.attrs
  if (!parsed.hasMarkup(live.type, attrs, live.marks) || parsed.isText || parsed.childCount !== live.childCount) return false
  for (let i = 0; i < parsed.childCount; i++) {
    if (!sameVisualDocument(parsed.child(i), live.child(i))) return false
  }
  return true
}

function revealSourceRange(from: number, to: number) {
  const mirror = document.createElement('div')
  const style = getComputedStyle(sourceEl)
  Object.assign(mirror.style, {
    position: 'absolute', visibility: 'hidden', boxSizing: 'border-box',
    width: `${sourceEl.clientWidth}px`, font: style.font, lineHeight: style.lineHeight,
    padding: style.padding, whiteSpace: 'pre-wrap', overflowWrap: 'break-word', tabSize: style.tabSize
  })
  const marker = document.createElement('span')
  marker.textContent = sourceEl.value.slice(from, to)
  mirror.append(sourceEl.value.slice(0, from), marker)
  mainEl.appendChild(mirror)
  const top = marker.getBoundingClientRect().top - mirror.getBoundingClientRect().top
  mirror.remove()
  sourceEl.focus()
  sourceEl.setSelectionRange(from, to)
  sourceEl.scrollTop = top - sourceEl.clientHeight / 2
}

// ---------- 侧边栏目录树 ----------
// 记住展开状态，重建树时保持（新建子项后能立刻看到）
const expanded = new Set<string>()
let folderTree: TreeNode[] = []

// 目录名放到底部操作栏（Typora 也是这个位置），面板顶部不再有标题行
function setFolderLabel(dir: string | null) {
  const el = $('filebar-name')
  el.textContent = dir ? basename(dir) : ''
  el.title = dir ?? ''
}

function showEmptyTree() {
  setFolderLabel(null)
  folderTree = []
  resetFolderSearch()
  treeEl.innerHTML = '<div class="tree-empty">右键可新建，Ctrl+Shift+O 打开文件夹</div>'
  if (sidePanel === 'files') updateSideSearchButton()
}

async function loadFolder(dir: string) {
  let tree: TreeNode[]
  try {
    tree = await api.readTree(dir)
  } catch {
    // 目录已经不存在（被删/改名/同步盘移除）：不要留下一个只有名字没有内容的空面板
    folder = null
    localStorage.removeItem('folder')
    showEmptyTree()
    return
  }
  if (folder !== dir) {
    folder = dir
    resetFolderSearch()
  }
  setFolderLabel(dir)
  folderTree = tree
  refreshTree()
  localStorage.setItem('folder', dir)
}

function refreshTree() {
  const query = fileSearchQueries.name.trim().toLowerCase()
  const tree = renderTree(folderTree, query)
  treeEl.replaceChildren(tree)
  if (query && !tree.childElementCount) treeEl.innerHTML = '<div class="tree-empty">没有匹配的文件</div>'
  highlightActive()
  if (sidePanel === 'files') updateSideSearchButton()
}

const ICON_FOLDER =
  '<svg viewBox="0 0 16 16" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.25" stroke-linejoin="round"><path d="M1.9 4.3a1 1 0 0 1 1-1h3l1.4 1.8h6.8a1 1 0 0 1 1 1v6.6a1 1 0 0 1-1 1H2.9a1 1 0 0 1-1-1z"/></svg>'
const ICON_FILE =
  '<svg viewBox="0 0 16 16" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.25" stroke-linejoin="round"><path d="M4.2 1.9h4.9L12.8 5.6v8.5a1 1 0 0 1-1 1H4.2a1 1 0 0 1-1-1V2.9a1 1 0 0 1 1-1z"/><path d="M9 2.1v3.6h3.7"/></svg>'

function renderTree(nodes: TreeNode[], query: string): HTMLElement {
  const ul = document.createElement('ul')
  for (const n of nodes) {
    const child = n.children ? renderTree(n.children, query) : null
    if (query && !(child ? child.childElementCount : n.name.toLowerCase().includes(query))) continue
    const li = document.createElement('li')
    const isDir = child !== null
    const open = !!query || expanded.has(n.path)
    const row = document.createElement('div')
    row.className = 'node ' + (isDir ? 'dir' : 'file')
    row.dataset.path = n.path
    row.title = n.path
    const caret = document.createElement('span')
    caret.className = isDir ? 'caret' + (open ? ' open' : '') : 'caret-space'
    const icon = document.createElement('span')
    icon.className = 'node-icon ' + (isDir ? 'dir' : 'file')
    icon.innerHTML = isDir ? ICON_FOLDER : ICON_FILE
    const label = document.createElement('span')
    label.className = 'label'
    label.textContent = n.name
    row.append(caret, icon, label)
    li.appendChild(row)
    if (child) {
      child.hidden = !open
      li.appendChild(child)
      row.onclick = () => {
        const nowOpen = child.hidden
        if (!query) {
          if (nowOpen) expanded.add(n.path)
          else expanded.delete(n.path)
        }
        child.hidden = !nowOpen
        caret.classList.toggle('open', nowOpen)
      }
    } else {
      row.onclick = () => openPath(n.path)
    }
    // 右键：建在目录内、或文件所在目录；同时带上节点自身，用于重命名 / 删除
    row.oncontextmenu = (e) => {
      e.preventDefault()
      e.stopPropagation()
      openTreeMenu(e.clientX, e.clientY, isDir ? n.path : dirname(n.path), { path: n.path, name: n.name, isDir })
    }
    ul.appendChild(li)
  }
  return ul
}

// 从已打开的根目录一路展开到目标目录，保证新建出来的节点可见
function expandTo(dir: string) {
  if (!folder) return
  expanded.add(folder)
  let p = folder
  for (const seg of dir.slice(folder.length).split(/[\\/]/).filter(Boolean)) {
    p = p.endsWith('\\') || p.endsWith('/') ? p + seg : p + '\\' + seg
    expanded.add(p)
  }
}

function highlightActive() {
  treeEl.querySelectorAll('.node.file').forEach((el) => {
    el.classList.toggle('active', (el as HTMLElement).dataset.path === active?.path)
  })
}

// ---------- 目录树右键菜单 ----------
let ctxMenu: HTMLElement | null = null

function closeTreeMenu() {
  ctxMenu?.remove()
  ctxMenu = null
}

type TreeHit = { path: string; name: string; isDir: boolean }

function openTreeMenu(x: number, y: number, targetDir: string | null, hit?: TreeHit) {
  closeTreeMenu()
  const menu = document.createElement('div')
  menu.className = 'ctx-menu'
  const addItem = (label: string, onClick: () => void, danger = false) => {
    const item = document.createElement('div')
    item.className = 'ctx-item' + (danger ? ' danger' : '')
    item.textContent = label
    item.onclick = () => {
      closeTreeMenu()
      onClick()
    }
    menu.appendChild(item)
  }
  const addSep = () => {
    const sep = document.createElement('div')
    sep.className = 'ctx-sep'
    menu.appendChild(sep)
  }
  // 新建的落点：右键目录就是它本身，右键文件则是它所在目录
  addItem('新建文件', () => createNode(targetDir, 'file'))
  addItem('新建目录', () => createNode(targetDir, 'dir'))
  if (hit) {
    addSep()
    addItem('重命名', () => renameNode(hit))
    addItem('删除', () => deleteNode(hit), true)
  } else if (!targetDir) {
    addSep()
    addItem('打开文件夹…', () => openFolder())
  }
  document.body.appendChild(menu)
  // 靠右下角时往回收，避免出屏
  const r = menu.getBoundingClientRect()
  menu.style.left = `${Math.max(4, Math.min(x, window.innerWidth - r.width - 6))}px`
  menu.style.top = `${Math.max(4, Math.min(y, window.innerHeight - r.height - 6))}px`
  ctxMenu = menu
}

document.addEventListener('mousedown', (e) => {
  if (ctxMenu && !ctxMenu.contains(e.target as Node)) closeTreeMenu()
})
window.addEventListener('blur', closeTreeMenu)
$('tree').addEventListener('scroll', closeTreeMenu)

// 面板任意空白处（含「未打开文件夹」标题区）右键都能出菜单
$('panel-files').addEventListener('contextmenu', (e) => {
  if ((e.target as HTMLElement).closest('.node')) return
  e.preventDefault()
  openTreeMenu(e.clientX, e.clientY, folder)
})

// 底部操作栏：+ 直接新建文件（没有根目录时会先让你选位置），⋮ 弹出同一套菜单（贴按钮上方展开）
$('btn-new-file').onclick = () => createNode(folder, 'file')
$('btn-file-more').onclick = (e) => {
  const r = (e.currentTarget as HTMLElement).getBoundingClientRect()
  openTreeMenu(r.left, r.top, folder)
  if (!ctxMenu) return
  const m = ctxMenu.getBoundingClientRect()
  ctxMenu.style.top = `${Math.max(4, r.top - m.height - 2)}px`
  ctxMenu.style.left = `${Math.max(4, Math.min(r.left - 4, window.innerWidth - m.width - 6))}px`
}

// ---------- 新建文件 / 目录：先问名字 ----------
function askConfirm(message: string, okLabel = '确定'): Promise<boolean> {
  return new Promise((resolve) => {
    const mask = document.createElement('div')
    mask.className = 'modal-mask'
    const box = document.createElement('div')
    box.className = 'modal'
    const text = document.createElement('div')
    text.className = 'modal-text'
    text.textContent = message
    const btns = document.createElement('div')
    btns.className = 'modal-btns'
    const cancel = document.createElement('button')
    cancel.textContent = '取消'
    const ok = document.createElement('button')
    ok.className = 'primary danger'
    ok.textContent = okLabel
    btns.append(cancel, ok)
    box.append(text, btns)
    mask.appendChild(box)
    document.body.appendChild(mask)
    ok.focus()
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation()
        done(false)
      } else if (e.key === 'Enter') {
        e.stopPropagation()
        done(true)
      }
    }
    const done = (v: boolean) => {
      document.removeEventListener('keydown', onKey, true)
      mask.remove()
      resolve(v)
    }
    document.addEventListener('keydown', onKey, true)
    ok.onclick = () => done(true)
    cancel.onclick = () => done(false)
    mask.onmousedown = (e) => {
      if (e.target === mask) done(false)
    }
  })
}

function askName(title: string, placeholder: string, value = ''): Promise<string | null> {
  return new Promise((resolve) => {
    const mask = document.createElement('div')
    mask.className = 'modal-mask'
    const box = document.createElement('div')
    box.className = 'modal'
    box.innerHTML = `<div class="modal-title">${title}</div>`
    const input = document.createElement('input')
    input.id = 'name-input'
    input.spellcheck = false
    input.placeholder = placeholder
    input.value = value
    const err = document.createElement('div')
    err.className = 'modal-error'
    const btns = document.createElement('div')
    btns.className = 'modal-btns'
    const cancel = document.createElement('button')
    cancel.textContent = '取消'
    const ok = document.createElement('button')
    ok.className = 'primary'
    ok.textContent = '确定'
    btns.append(cancel, ok)
    box.append(input, err, btns)
    mask.appendChild(box)
    document.body.appendChild(mask)
    input.focus()
    // 选中默认名的主体，方便直接改名
    const dot = input.value.lastIndexOf('.')
    input.setSelectionRange(0, dot > 0 ? dot : input.value.length)

    const done = (v: string | null) => {
      mask.remove()
      resolve(v)
    }
    const submit = () => {
      const v = input.value.trim()
      if (!v) {
        err.textContent = '名称不能为空'
        return
      }
      done(v)
    }
    ok.onclick = submit
    cancel.onclick = () => done(null)
    input.onkeydown = (e) => {
      e.stopPropagation()
      if (e.key === 'Enter') submit()
      else if (e.key === 'Escape') done(null)
    }
    mask.onmousedown = (e) => {
      if (e.target === mask) done(null)
    }
  })
}

// 没有根目录时也要能直接新建，全程不弹「选位置」：
// 1) 有打开的根目录 → 用根目录（或右键指定的子目录）
// 2) 有打开的文件 → 建在它旁边；3) 否则 → 默认工作目录（文档\inkmd）
// 注意：这些决定都发生在「名字已确认」之后，中途取消不会切目录、也不会建默认目录
async function createNode(targetDir: string | null, kind: 'file' | 'dir') {
  const name = await askName(
    kind === 'file' ? '新建文件' : '新建目录',
    kind === 'file' ? '文件名，例如 笔记.md' : '目录名',
    kind === 'file' ? '未命名.md' : '新建目录'
  )
  if (!name) return
  const dir = targetDir ?? folder ?? (active?.path ? dirname(active.path) : await api.defaultWorkspace())
  const r = kind === 'file' ? await api.newFile(dir, name) : await api.newFolder(dir, name)
  if (!r.ok) {
    alert(r.error ?? '创建失败')
    return
  }
  if (targetDir) expandTo(dir) // 根目录已存在时，把到目标目录的链路展开
  await loadFolder(folder ?? dir)
  setFileSearchMode('name')
  showPanel('files')
  if (kind === 'file' && r.path) await openPath(r.path)
}

async function openFolder() {
  const dir = await api.openFolderDialog('打开文件夹')
  if (dir) {
    await loadFolder(dir)
    showPanel('files')
  }
}
$('btn-open-folder').onclick = openFolder

// 重命名：磁盘改名 + 同步已打开标签的路径 + 同步展开状态
async function renameNode(hit: TreeHit) {
  const name = await askName('重命名', hit.isDir ? '新的目录名' : '新的文件名', hit.name)
  if (!name || name === hit.name) return
  const r = await api.renameEntry(hit.path, name)
  if (!r.ok) {
    alert(r.error ?? '重命名失败')
    return
  }
  const next = r.path ?? hit.path
  const inside = (p: string) => p === hit.path || (hit.isDir && (p.startsWith(hit.path + '\\') || p.startsWith(hit.path + '/')))
  for (const t of tabs) {
    if (t.path && inside(t.path)) t.path = next + t.path.slice(hit.path.length)
  }
  for (const p of [...expanded]) {
    if (inside(p)) {
      expanded.delete(p)
      expanded.add(next + p.slice(hit.path.length))
    }
  }
  if (folder) await loadFolder(folder)
  refreshUI()
  highlightActive()
}

// 删除：先进回收站，可还原；受影响的标签先关掉（未保存时按保存流程处理）
async function deleteNode(hit: TreeHit) {
  const tip = hit.isDir
    ? `删除文件夹「${hit.name}」？\n里面的内容会一起移入回收站，可从回收站还原。`
    : `删除文件「${hit.name}」？\n会移入回收站，可从回收站还原。`
  if (!(await askConfirm(tip, '删除'))) return
  const inside = (p: string) => p === hit.path || (hit.isDir && (p.startsWith(hit.path + '\\') || p.startsWith(hit.path + '/')))
  for (const t of [...tabs]) {
    if (!t.path || !inside(t.path)) continue
    await closeTab(t)
    if (tabs.includes(t)) return // 用户在保存确认里点了取消
  }
  const r = await api.deleteEntry(hit.path)
  if (!r.ok) {
    alert(r.error ?? '删除失败')
    return
  }
  for (const p of [...expanded]) if (inside(p)) expanded.delete(p)
  if (folder) await loadFolder(folder)
  refreshUI()
  highlightActive()
}

// ---------- 拖拽 ----------
document.addEventListener('dragover', (e) => e.preventDefault())
document.addEventListener(
  'drop',
  (e) => {
    const files = Array.from(e.dataTransfer?.files ?? [])
    const mds = files.map((f) => api.pathForFile(f)).filter((p) => /\.(md|markdown)$/i.test(p))
    const imgs = imageFiles(e.dataTransfer)
    if (!mds.length && !imgs.length) return
    e.preventDefault()
    e.stopImmediatePropagation()
    mds.forEach((p) => openPath(p))
    if (imgs.length) insertImages(imgs)
  },
  true
)

// ---------- 查找 / 替换 ----------
const findbar = $('findbar')
const findInput = $<HTMLInputElement>('find-input')
const replaceInput = $<HTMLInputElement>('replace-input')
const findCount = $('find-count')
const replaceRow = $('replace-row')

type Hit = { from: number; to: number }
let hits: Hit[] = []
let hitIndex = 0

const HL_ALL = 'inkmd-find'
const HL_CUR = 'inkmd-find-active'
const HL_FOLDER = 'inkmd-folder-hit'
const highlightStore = () => CSS.highlights

function visualRange(view: EditorView, hit: Hit) {
  const start = view.domAtPos(hit.from, 1)
  const end = view.domAtPos(hit.to, -1)
  const range = document.createRange()
  range.setStart(start.node, start.offset)
  range.setEnd(end.node, end.offset)
  return range
}

function scrollToVisualRange(range: Range) {
  const rect = range.getClientRects()[0]
  if (!rect) return false
  const { top, height } = mainEl.getBoundingClientRect()
  mainEl.scrollTop += rect.top + rect.height / 2 - top - height / 2
  return true
}

// 用高亮标出命中，保留当前编辑选区和焦点。
function paintHits() {
  const store = highlightStore()
  if (!store) return
  const all = new Highlight()
  const current = new Highlight()
  if (!sourceMode && editorOwner === active) {
    crepe?.editor.action((ctx) => {
      const view = ctx.get(editorViewCtx)
      hits.forEach((hit, index) => {
        try {
          const range = visualRange(view, hit)
          ;(index === hitIndex ? current : all).add(range)
        } catch {
          // 编辑器刚更新时，下一轮重算失效的范围。
        }
      })
    })
  }
  store.set(HL_ALL, all)
  store.set(HL_CUR, current)
}

function clearHitsPaint() {
  const store = highlightStore()
  store?.delete(HL_ALL)
  store?.delete(HL_CUR)
}

function findLiteralHits(text: string, pattern: RegExp, offset = 0): Hit[] {
  return Array.from(text.matchAll(pattern), match => ({
    from: offset + match.index,
    to: offset + match.index + match[0].length
  }))
}

function literalPattern(query: string) {
  return new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'giu')
}

function findVisualHits(doc: ProseNode, query: string): Hit[] {
  const pattern = literalPattern(query)
  const found: Hit[] = []
  doc.descendants((node, pos) => {
    if (!node.isTextblock) return
    let text = ''
    let start = 0
    const flush = () => {
      if (!text) return
      for (const hit of findLiteralHits(text, pattern, start)) found.push(hit)
      text = ''
    }
    node.forEach((child, offset) => {
      if (!child.isText) {
        flush()
        return
      }
      if (!text) start = pos + 1 + offset
      text += child.text
    })
    flush()
    return false
  })
  return found
}

function collectHits(): Hit[] {
  const query = findInput.value
  if (!query) return []
  if (sourceMode) return findLiteralHits(sourceEl.value, literalPattern(query))
  if (editorOwner !== active) return []
  return crepe?.editor.action(ctx => findVisualHits(ctx.get(editorViewCtx).state.doc, query)) ?? []
}

function updateCount() {
  const query = findInput.value
  if (!query) {
    findCount.textContent = ''
    findCount.classList.remove('none')
    return
  }
  const empty = hits.length === 0
  findCount.textContent = empty ? '无结果' : `${hitIndex + 1}/${hits.length}`
  findCount.classList.toggle('none', empty)
}

function scrollToCurrent() {
  const h = hits[hitIndex]
  if (!h) return
  if (sourceMode) {
    sourceEl.setSelectionRange(h.from, h.to)
    const line = sourceEl.value.slice(0, h.from).split('\n').length - 1
    const all = sourceEl.value.split('\n').length || 1
    sourceEl.scrollTop = (line / all) * sourceEl.scrollHeight - sourceEl.clientHeight / 2
    return
  }
  crepe?.editor.action((ctx) => {
    const view = ctx.get(editorViewCtx)
    try {
      scrollToVisualRange(visualRange(view, h))
    } catch {
      // 忽略
    }
  })
}

// resetIndex=true 用于输入变化；false 用于内容变化（保持当前位置）
function runFind(resetIndex = false, scroll = true) {
  const anchor = hits[hitIndex]?.from ?? -1
  hits = collectHits()
  if (!hits.length) hitIndex = 0
  else if (resetIndex || anchor < 0) hitIndex = 0
  else {
    const next = hits.findIndex((h) => h.from >= anchor)
    hitIndex = next >= 0 ? next : hits.length - 1
  }
  paintHits()
  updateCount()
  if (scroll && hits.length) scrollToCurrent()
}

function gotoHit(delta: number) {
  if (!hits.length) return
  hitIndex = (hitIndex + delta + hits.length) % hits.length
  paintHits()
  updateCount()
  scrollToCurrent()
}

function openFind(withReplace = false) {
  findbar.hidden = false
  replaceRow.hidden = !withReplace
  // 有标签栏时把面板压到标签栏下面，避免遮挡
  findbar.style.top = `${tabbarEl.offsetHeight + 10}px`
  $('find-replace-toggle').classList.toggle('on', withReplace)
  if (!findInput.value) {
    const sel = sourceMode
      ? sourceEl.value.slice(sourceEl.selectionStart, sourceEl.selectionEnd)
      : window.getSelection()?.toString() ?? ''
    if (sel && sel.length <= 120 && !sel.includes('\n')) findInput.value = sel
  }
  findInput.focus()
  findInput.select()
  runFind(true, false)
}

function closeFind() {
  findbar.hidden = true
  $('find-replace-toggle').classList.remove('on')
  clearHitsPaint()
  hits = []
  hitIndex = 0
  if (sourceMode) sourceEl.focus()
  else crepe?.editor.action((ctx) => ctx.get(editorViewCtx).focus())
}

function replaceCurrent() {
  const selected = hits[hitIndex]
  if (!selected) return
  const h = collectHits().find(hit => hit.from === selected.from && hit.to === selected.to)
  if (!h) {
    runFind(false, false)
    return
  }
  const text = replaceInput.value
  if (sourceMode) {
    editSourceRange(text, h.from, h.to)
  } else {
    crepe?.editor.action((ctx) => {
      const view = ctx.get(editorViewCtx)
      view.dispatch(view.state.tr.insertText(text, h.from, h.to))
    })
  }
  runFind(false)
}

function replaceAllHits() {
  const ranges = collectHits()
  if (!ranges.length) return
  const text = replaceInput.value
  if (sourceMode) {
    const original = sourceEl.value
    let from = 0
    let updated = ''
    for (const hit of ranges) {
      updated += original.slice(from, hit.from) + text
      from = hit.to
    }
    sourceEl.value = updated + original.slice(from)
    sourceEl.dispatchEvent(new Event('input'))
  } else {
    crepe?.editor.action((ctx) => {
      const view = ctx.get(editorViewCtx)
      const tr = view.state.tr
      // 从后往前替换，保留尚未处理的命中位置。
      for (const hit of ranges.reverse()) tr.insertText(text, hit.from, hit.to)
      view.dispatch(tr)
    })
  }
  runFind(true, false)
  findCount.textContent = `已替换 ${ranges.length} 处`
}

findInput.addEventListener('input', () => runFind(true))
findInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') {
    e.preventDefault()
    gotoHit(e.shiftKey ? -1 : 1)
  } else if (e.key === 'Escape') {
    e.preventDefault()
    closeFind()
  }
})
replaceInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') {
    e.preventDefault()
    replaceCurrent()
  } else if (e.key === 'Escape') {
    e.preventDefault()
    closeFind()
  }
})
$('find-next').onclick = () => gotoHit(1)
$('find-prev').onclick = () => gotoHit(-1)
$('find-close').onclick = closeFind
$('find-replace-toggle').onclick = () => {
  const show = replaceRow.hidden
  replaceRow.hidden = !show
  $('find-replace-toggle').classList.toggle('on', show)
  if (show) {
    replaceInput.focus()
    if (!hits.length) runFind(true, false)
  } else {
    findInput.focus()
  }
}
$('replace-one').onclick = replaceCurrent
$('replace-all').onclick = replaceAllHits

// 焦点在正文里时也能 Esc 关掉查找条
document.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape' || findbar.hidden) return
  e.preventDefault()
  closeFind()
})

// ---------- 自动保存 ----------
let autoSave = true
let closingWindow = false
const saveTimers = new Map<Tab, number>()
const saving = new Map<Tab, Promise<boolean>>()

function updateSaveHint() {
  const el = $('status-save')
  if (active?.saveProblem === 'conflict') el.textContent = '文件已在外部修改，已暂停自动保存'
  else if (active?.saveProblem === 'failed') el.textContent = '保存失败，编辑稿已保留'
  else if (active?.holdAutoSave && tabDirty(active)) el.textContent = '已恢复未保存的编辑稿'
  else if (active?.savedAt && !tabDirty(active)) {
    const d = new Date(active.savedAt)
    el.textContent = `已保存 ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
  } else el.textContent = ''
}

function cancelAutoSave(t: Tab) {
  clearTimeout(saveTimers.get(t))
  saveTimers.delete(t)
}

function canAutoSave(t: Tab) {
  return autoSave && !closingWindow && t.path && t.saveProblem !== 'conflict' && !t.holdAutoSave
}

function scheduleAutoSave(t: Tab) {
  cancelAutoSave(t)
  if (!canAutoSave(t)) return
  const timer = window.setTimeout(() => {
    saveTimers.delete(t)
    void queueSave(t, true)
  }, 1200)
  saveTimers.set(t, timer)
}

function queueSave(t: Tab, automatic = false, target?: { path: string; revision: string | null }): Promise<boolean> {
  if (!automatic) cancelAutoSave(t)
  const originalPath = t.path
  const path = target?.path ?? originalPath
  if (!path) return Promise.resolve(false)
  const md = tabMarkdown(t)
  const previous = saving.get(t) ?? Promise.resolve()
  const pending = previous.then(async () => {
    if (!tabs.includes(t) || t.path !== originalPath) return false
    if (automatic && (!canAutoSave(t) || md === t.saved || md !== tabMarkdown(t))) return false
    try {
      const result = await api.writeFile(path, md, target ? target.revision : t.diskRevision)
      if (!result.ok) {
        if (target) alert('目标文件已变化，请重新选择保存位置。')
        else t.saveProblem = 'conflict'
        return false
      }
      t.path = path
      t.diskRevision = result.revision
      t.saved = md
      t.savedAt = Date.now()
      t.saveProblem = null
      t.holdAutoSave = false
      if (target && tabDirty(t)) scheduleAutoSave(t)
      return true
    } catch {
      if (t.saveProblem !== 'conflict') t.saveProblem = 'failed'
      return false
    } finally {
      scheduleSession()
      if (t === active) {
        refreshUI()
        updateSaveHint()
      } else renderTabs()
    }
  })
  saving.set(t, pending)
  const clear = () => {
    if (saving.get(t) === pending) saving.delete(t)
  }
  void pending.then(clear, clear)
  return pending
}

// ---------- 崩溃恢复：未保存内容定时快照 ----------
let sessionTimer = 0
let sessionWriting = Promise.resolve()
// 启动时先别写快照：否则「没有脏标签」的第一次落盘会把待恢复文件直接删掉，
// 用户还没回答「是否恢复」就已经丢了内容
let sessionReady = false

function scheduleSession() {
  clearTimeout(sessionTimer)
  sessionTimer = window.setTimeout(writeSession, 2000)
}

function writeSession() {
  sessionTimer = 0
  if (!sessionReady) return
  sessionWriting = sessionWriting.then(async () => {
    const dirty = tabs
      .map((t) => ({ t, content: tabMarkdown(t) }))
      .filter(({ t, content }) => (t.path ? content !== t.saved : content.trim() !== ''))
    if (!dirty.length) {
      await api.clearSession()
      return
    }
    await api.saveSession({
      at: Date.now(),
      activeIndex: Math.max(0, dirty.findIndex(({ t }) => t === active)),
      tabs: dirty.map(({ t, content }) => ({ path: t.path, content, diskRevision: t.diskRevision }))
    })
  }).catch(() => {
    // 快照失败不打断编辑
  })
}

// 内容变化后的统一动作：刷新命中、排自动保存、排会话快照
function onContentChanged() {
  highlightStore()?.delete(HL_FOLDER)
  if (!findbar.hidden) runFind(false, false)
  scheduleAutoSave(active)
  scheduleSession()
  updateSaveHint()
}

// 失焦时立刻落一次快照，别等 2 秒防抖
window.addEventListener('blur', () => {
  if (!sessionTimer) return
  clearTimeout(sessionTimer)
  sessionTimer = 0
  writeSession()
})

async function restoreSession() {
  try {
    const s = await api.readSession()
    if (!s?.tabs?.length) return
    const ok = await api.confirmRestore(s.tabs.length, s.at ?? 0)
    if (!ok) {
      await api.clearSession()
      return
    }
    const restored: Tab[] = []
    for (const e of s.tabs) {
      const disk = e.path ? await api.readFile(e.path).catch(() => undefined) : null
      const diskRevision = disk?.revision ?? null
      const conflict = !!e.path && (disk === undefined || diskRevision !== (e.diskRevision ?? null))
      const saved = disk ? normalizeMd(disk.content) : ''
      restored.push(newTab({
        path: e.path, content: e.content, saved, fresh: false,
        diskRevision: e.diskRevision ?? null, saveProblem: conflict ? 'conflict' : null, holdAutoSave: true
      }))
    }
    if (!restored.length) return
    tabs.splice(0, tabs.length, ...restored)
    await showTab(restored[Math.min(s.activeIndex ?? 0, restored.length - 1)])
    await syncWatch()
  } finally {
    sessionReady = true
  }
}

// ---------- 主进程事件 ----------
api.on('menu', async (cmd: string) => {
  if (cmd.startsWith('fmt:')) return format(cmd.slice(4))
  if (cmd.startsWith('theme:')) {
    const id = cmd.slice(6)
    if (isTheme(id)) applyTheme(id)
    return
  }
  switch (cmd) {
    case 'new': return showTab(newTab())
    case 'open-file': {
      const p = await api.openFileDialog()
      if (p) openPath(p)
      return
    }
    case 'open-folder': return openFolder()
    case 'save': return save()
    case 'save-as': return saveAs()
    case 'export-html': return exportDoc('html')
    case 'export-pdf': return exportDoc('pdf')
    case 'search-folder': return openFileSearch('content')
    case 'find': return openFind(false)
    case 'replace': return openFind(true)
    case 'find-next': return gotoHit(1)
    case 'close-tab': return closeTab(active)
    case 'next-tab': return showTab(tabs[(tabs.indexOf(active) + 1) % tabs.length])
    case 'prev-tab': return showTab(tabs[(tabs.indexOf(active) - 1 + tabs.length) % tabs.length])
    case 'toggle-sidebar': return document.body.classList.toggle('no-sidebar')
    case 'toggle-outline': return showPanel($('panel-outline').hidden ? 'outline' : 'files')
    case 'show-outline': return showPanel('outline')
    case 'show-files':
      if (sidePanel === 'files') closeSideSearch()
      return showPanel('files')
    case 'toggle-source': return toggleSource()
  }
})

api.on('open-path', (p: string) => openPath(p))

api.on('file-changed', async (p: string) => {
  const t = tabs.find((x) => x.path && pathKey(x.path) === pathKey(p))
  if (!t) return
  await saving.get(t)
  const revision = t.diskRevision
  const doc = await api.readFile(p).catch(() => undefined)
  if (doc === undefined) return
  await updateEditor(async () => {
    if (!tabs.includes(t) || !t.path || pathKey(t.path) !== pathKey(p) || t.diskRevision !== revision || saving.has(t)) return
    if ((doc?.revision ?? null) === revision) return
    if (!doc || tabDirty(t)) {
      t.saveProblem = 'conflict'
      cancelAutoSave(t)
      scheduleSession()
      if (t === active) updateSaveHint()
      return
    }
    const text = normalizeMd(doc.content)
    Object.assign(t, { diskRevision: doc.revision, saved: text, content: text, fresh: true, saveProblem: null, savedAt: 0 })
    if (t === active) await activateTab(t)
  })
})

api.on('request-close', async () => {
  if (closingWindow) return
  closingWindow = true
  try {
    for (const t of saveTimers.keys()) cancelAutoSave(t)
    await Promise.all(saving.values())
    await editorUpdate
    for (const t of [...tabs]) {
      if (!tabDirty(t)) continue
      await showTab(t)
      if (!(await confirmLeave(t))) return
    }
    sessionReady = false
    clearTimeout(sessionTimer)
    await sessionWriting
    await api.clearSession()
    api.forceClose()
  } finally {
    closingWindow = false
    if (sessionReady) for (const t of tabs) if (tabDirty(t)) scheduleAutoSave(t)
  }
})

api.on('autosave', (v: boolean) => {
  autoSave = !!v
  if (!autoSave) for (const t of saveTimers.keys()) cancelAutoSave(t)
})

api.on('update-status', (t: string) => {
  $('status-update').textContent = t ?? ''
})

// 底栏按钮：‹ 切换侧边栏，</> 源码模式
$('btn-sidebar').onclick = () => document.body.classList.toggle('no-sidebar')
$('btn-source').onclick = () => toggleSource()

// ---------- 启动 ----------
showPanel(localStorage.getItem('panel') === 'outline' ? 'outline' : 'files')
api.autoSaveState().then((v) => {
  autoSave = v
})

active = newTab()
showTab(active)
  .then(restoreSession)
  .then(() => {
    const f = localStorage.getItem('folder')
    if (f) loadFolder(f).catch(() => localStorage.removeItem('folder'))
    else showEmptyTree()
  })
  .catch(() => {
    // 恢复失败不应该挡住正常启动
  })
