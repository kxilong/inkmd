import { app, BrowserWindow, dialog, ipcMain, Menu, shell, protocol, net, nativeTheme } from 'electron'
import { join, extname, dirname, basename, resolve } from 'node:path'
import { randomUUID } from 'node:crypto'
import { pathToFileURL } from 'node:url'
import { promises as fs, existsSync } from 'node:fs'
import chokidar, { FSWatcher } from 'chokidar'
import electronUpdater from 'electron-updater'
import { searchFolder } from './folder-search'
import { makeExportHtml } from './export'
import { fileRevision } from './file-revision'
const { autoUpdater } = electronUpdater

// 主题：与 Typora 内置主题同名同序
const THEMES = ['github', 'newsprint', 'night', 'pixyll', 'whitey'] as const
type ThemeId = (typeof THEMES)[number]
const THEME_LABEL: Record<ThemeId, string> = {
  github: 'Github',
  newsprint: 'Newsprint',
  night: 'Night',
  pixyll: 'Pixyll',
  whitey: 'Whitey'
}
// 窗口底色：切换主题时同步，避免加载瞬间露出上一套配色
const THEME_BG: Record<ThemeId, string> = {
  github: '#ffffff',
  newsprint: '#f3f2ee',
  night: '#363b40',
  pixyll: '#ffffff',
  whitey: '#fefefe'
}

let win: BrowserWindow | null = null
let watcher: FSWatcher | null = null

// 窗口图标：打包后由 exe 内嵌资源提供，开发态需要显式指定，否则任务栏显示 Electron 默认图标
function windowIcon(): string | undefined {
  if (app.isPackaged) return undefined
  const p = join(app.getAppPath(), 'build', 'icon.ico')
  return existsSync(p) ? p : undefined
}

const MD_EXT = ['.md', '.markdown']

// localfile://local/C:/path/to/img.png -> 读取本地文件（dev 和打包后都能显示相对路径图片）
protocol.registerSchemesAsPrivileged([
  { scheme: 'localfile', privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true } }
])

function fileFromArgv(argv: string[]): string | null {
  const f = argv.slice(1).find((a) => MD_EXT.includes(extname(a).toLowerCase()))
  return f ?? null
}

// 单实例：双击第二个 .md 时，交给已打开的窗口
if (!app.requestSingleInstanceLock()) {
  app.quit()
} else {
  app.on('second-instance', (_e, argv) => {
    const f = fileFromArgv(argv)
    if (win) {
      if (win.isMinimized()) win.restore()
      win.focus()
      if (f) win.webContents.send('open-path', f)
    }
  })
}

function createWindow() {
  win = new BrowserWindow({
    width: 1200,
    height: 800,
    title: 'Inkmd',
    icon: windowIcon(),
    backgroundColor: THEME_BG.github,
    autoHideMenuBar: false,
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      sandbox: false
    }
  })

  const initial = fileFromArgv(process.argv)
  win.webContents.on('did-finish-load', () => {
    if (initial) win?.webContents.send('open-path', initial)
  })

  if (process.env['ELECTRON_RENDERER_URL']) win.loadURL(process.env['ELECTRON_RENDERER_URL'])
  else win.loadFile(join(__dirname, '../renderer/index.html'))

  win.on('close', (e) => {
    // 交给渲染进程判断是否有未保存修改
    if (!(win as any).__forceClose) {
      e.preventDefault()
      win?.webContents.send('request-close')
    }
  })

  buildMenu()
}

function send(ch: string) {
  win?.webContents.send('menu', ch)
}

let currentTheme: ThemeId = 'github'
let autoSaveEnabled = true

function buildMenu() {
  const f = (cmd: string) => () => send('fmt:' + cmd)
  const menu = Menu.buildFromTemplate([
    {
      label: '文件(&F)',
      submenu: [
        { label: '新建', accelerator: 'CmdOrCtrl+N', click: () => send('new') },
        { label: '打开…', accelerator: 'CmdOrCtrl+O', click: () => send('open-file') },
        { label: '打开文件夹…', accelerator: 'CmdOrCtrl+Shift+O', click: () => send('open-folder') },
        { type: 'separator' },
        { label: '保存', accelerator: 'CmdOrCtrl+S', click: () => send('save') },
        { label: '另存为…', accelerator: 'CmdOrCtrl+Shift+S', click: () => send('save-as') },
        { type: 'separator' },
        {
          label: '自动保存',
          type: 'checkbox',
          checked: autoSaveEnabled,
          click: () => {
            autoSaveEnabled = !autoSaveEnabled
            win?.webContents.send('autosave', autoSaveEnabled)
            buildMenu()
          }
        },
        { type: 'separator' },
        {
          label: '导出',
          submenu: [
            { label: 'PDF', accelerator: 'CmdOrCtrl+P', click: () => send('export-pdf') },
            { label: 'HTML', click: () => send('export-html') }
          ]
        },
        { type: 'separator' },
        { label: '关闭', accelerator: 'CmdOrCtrl+W', click: () => send('close-tab') },
        { role: 'quit', label: '退出' }
      ]
    },
    {
      label: '编辑(&E)',
      submenu: [
        { role: 'undo', label: '撤销' },
        { role: 'redo', label: '重做' },
        { type: 'separator' },
        { role: 'cut', label: '剪切' },
        { role: 'copy', label: '复制' },
        { role: 'paste', label: '粘贴' },
        { role: 'pasteAndMatchStyle', label: '粘贴为纯文本' },
        { type: 'separator' },
        { label: '查找', accelerator: 'CmdOrCtrl+F', click: () => send('find') },
        { label: '查找下一个', accelerator: 'F3', click: () => send('find-next') },
        { label: '在文件夹中搜索', accelerator: 'CmdOrCtrl+Shift+F', click: () => send('search-folder') },
        { label: '替换', accelerator: 'CmdOrCtrl+H', click: () => send('replace') },
        { type: 'separator' },
        { role: 'selectAll', label: '全选' }
      ]
    },
    {
      label: '段落(&P)',
      submenu: [
        { label: '一级标题', accelerator: 'CmdOrCtrl+1', click: f('h1') },
        { label: '二级标题', accelerator: 'CmdOrCtrl+2', click: f('h2') },
        { label: '三级标题', accelerator: 'CmdOrCtrl+3', click: f('h3') },
        { label: '四级标题', accelerator: 'CmdOrCtrl+4', click: f('h4') },
        { label: '五级标题', accelerator: 'CmdOrCtrl+5', click: f('h5') },
        { label: '六级标题', accelerator: 'CmdOrCtrl+6', click: f('h6') },
        { type: 'separator' },
        { label: '段落', accelerator: 'CmdOrCtrl+0', click: f('paragraph') },
        { type: 'separator' },
        { label: '提升标题级别', accelerator: 'CmdOrCtrl+=', click: f('heading-up') },
        { label: '降低标题级别', accelerator: 'CmdOrCtrl+-', click: f('heading-down') },
        { type: 'separator' },
        { label: '表格', accelerator: 'CmdOrCtrl+T', click: f('table') },
        { label: '代码块', accelerator: 'CmdOrCtrl+Shift+K', click: f('code-block') },
        { label: '公式块', accelerator: 'CmdOrCtrl+Shift+M', click: f('math') },
        { type: 'separator' },
        { label: '引用', accelerator: 'CmdOrCtrl+Shift+Q', click: f('quote') },
        { type: 'separator' },
        { label: '有序列表', accelerator: 'CmdOrCtrl+Shift+[', click: f('ordered-list') },
        { label: '无序列表', accelerator: 'CmdOrCtrl+Shift+]', click: f('bullet-list') },
        { label: '任务列表', accelerator: 'CmdOrCtrl+Shift+X', click: f('task-list') },
        { type: 'separator' },
        { label: '水平分割线', click: f('hr') }
      ]
    },
    {
      label: '格式(&O)',
      submenu: [
        { label: '加粗', accelerator: 'CmdOrCtrl+B', click: f('bold') },
        { label: '斜体', accelerator: 'CmdOrCtrl+I', click: f('italic') },
        { label: '代码', accelerator: 'CmdOrCtrl+Shift+`', click: f('code') },
        { label: '删除线', accelerator: 'Alt+Shift+5', click: f('strike') },
        { type: 'separator' },
        { label: '超链接', accelerator: 'CmdOrCtrl+K', click: f('link') }
      ]
    },
    {
      label: '视图(&V)',
      submenu: [
        { label: '源代码模式', accelerator: 'CmdOrCtrl+/', click: () => send('toggle-source') },
        { type: 'separator' },
        { label: '显示 / 隐藏侧边栏', accelerator: 'CmdOrCtrl+Shift+L', click: () => send('toggle-sidebar') },
        { label: '大纲', accelerator: 'CmdOrCtrl+Shift+1', click: () => send('show-outline') },
        { label: '文件树', accelerator: 'CmdOrCtrl+Shift+3', click: () => send('show-files') },
        { type: 'separator' },
        { label: '下一个文件', accelerator: 'Ctrl+Tab', click: () => send('next-tab') },
        { label: '上一个文件', accelerator: 'Ctrl+Shift+Tab', click: () => send('prev-tab') },
        { type: 'separator' },
        { role: 'togglefullscreen', label: '全屏' },
        { role: 'toggleDevTools', label: '开发者工具' }
      ]
    },
    {
      label: '主题(&T)',
      // 用 checkbox 而不是 radio：radio 在 Windows 上会画一个圆点，checkbox 才是左侧打勾
      // 勾选状态由 currentTheme 决定，每次切主题都重建菜单，等价于单选
      submenu: THEMES.map((t) => ({
        label: THEME_LABEL[t],
        type: 'checkbox' as const,
        checked: currentTheme === t,
        click: () => {
          // 先改状态再重建：点已勾选的项时不能把勾去掉
          currentTheme = t
          send('theme:' + t)
          buildMenu()
        }
      }))
    },
    {
      label: '帮助(&H)',
      submenu: [
        { label: '检查更新…', click: () => checkForUpdates(true) },
        { label: `关于 Inkmd v${app.getVersion()}`, enabled: false }
      ]
    }
  ])
  Menu.setApplicationMenu(menu)
}

// ---------- IPC ----------
ipcMain.handle('dialog:openFile', async () => {
  const r = await dialog.showOpenDialog(win!, {
    properties: ['openFile'],
    filters: [{ name: 'Markdown', extensions: ['md', 'markdown'] }]
  })
  return r.canceled ? null : r.filePaths[0]
})

ipcMain.handle('dialog:openFolder', async (_e, title?: string) => {
  const r = await dialog.showOpenDialog(win!, {
    title: title ?? '打开文件夹',
    properties: ['openDirectory'],
    buttonLabel: '选择'
  })
  return r.canceled ? null : r.filePaths[0]
})

ipcMain.handle('dialog:saveAs', async (_e, defaultPath?: string) => {
  const r = await dialog.showSaveDialog(win!, {
    defaultPath: defaultPath ?? 'untitled.md',
    filters: [{ name: 'Markdown', extensions: ['md'] }]
  })
  return r.canceled ? null : r.filePath
})

ipcMain.handle('dialog:confirmDiscard', async () => {
  const r = await dialog.showMessageBox(win!, {
    type: 'warning',
    buttons: ['保存', '不保存', '取消'],
    defaultId: 0,
    cancelId: 2,
    message: '当前文件有未保存的修改，要保存吗？'
  })
  return (['save', 'discard', 'cancel'] as const)[r.response]
})

async function readDocument(p: string) {
  try {
    const data = await fs.readFile(p)
    return { content: data.toString('utf-8'), revision: fileRevision(data) }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw err
  }
}

ipcMain.handle('fs:read', (_e, p: string) => readDocument(p))

const pendingWrites = new Map<string, Promise<unknown>>()
ipcMain.handle('fs:write', async (_e, p: string, content: string, expectedRevision: string | null) => {
  const key = resolve(p).toLowerCase()
  const previous = pendingWrites.get(key) ?? Promise.resolve()
  const next = previous.catch(() => {}).then(async () => {
    const tmp = join(dirname(p), `.inkmd-${randomUUID()}.tmp`)
    try {
      await fs.writeFile(tmp, content, { encoding: 'utf-8', flag: 'wx' })
      const current = await readDocument(p)
      if ((current?.revision ?? null) !== expectedRevision) return { ok: false as const }
      await fs.rename(tmp, p)
      return { ok: true as const, revision: fileRevision(content) }
    } finally {
      await fs.unlink(tmp).catch(() => {})
    }
  })
  pendingWrites.set(key, next)
  try {
    return await next
  } finally {
    if (pendingWrites.get(key) === next) pendingWrites.delete(key)
  }
})

type TreeNode = { name: string; path: string; children?: TreeNode[] }

async function readTree(dir: string, depth = 0): Promise<TreeNode[]> {
  if (depth > 6) return []
  const entries = await fs.readdir(dir, { withFileTypes: true })
  const nodes: TreeNode[] = []
  for (const e of entries) {
    if (e.name.startsWith('.') || e.name === 'node_modules') continue
    const p = join(dir, e.name)
    if (e.isDirectory()) {
      // 空目录也要保留，否则「新建目录」建完在树里看不见
      nodes.push({ name: e.name, path: p, children: await readTree(p, depth + 1) })
    } else if (MD_EXT.includes(extname(e.name).toLowerCase())) {
      nodes.push({ name: e.name, path: p })
    }
  }
  return nodes.sort((a, b) => Number(!!b.children) - Number(!!a.children) || a.name.localeCompare(b.name))
}

ipcMain.handle('fs:tree', (_e, dir: string) => readTree(dir))

const folderSearches = new WeakMap<Electron.WebContents, AbortController>()
ipcMain.handle('fs:searchFolder', async ({ sender }, dir: string, query: string) => {
  folderSearches.get(sender)?.abort()
  const pending = new AbortController()
  folderSearches.set(sender, pending)
  try {
    return await searchFolder(dir, query.trim(), MD_EXT, pending.signal)
  } finally {
    if (folderSearches.get(sender) === pending) folderSearches.delete(sender)
  }
})

// ---------- 新建文件 / 新建目录 ----------
const INVALID_NAME = /[\\/:*?"<>|]/

async function createEntry(dir: string, rawName: string, kind: 'file' | 'dir') {
  let name = rawName.trim()
  if (!name) return { ok: false as const, error: '名称不能为空' }
  if (name === '.' || name === '..' || INVALID_NAME.test(name))
    return { ok: false as const, error: '名称不能包含 \\ / : * ? " < > | 这些字符' }
  if (kind === 'file' && !MD_EXT.includes(extname(name).toLowerCase())) name += '.md'
  const target = join(dir, name)
  if (basename(target) !== name) return { ok: false as const, error: '名称不合法' }
  try {
    await fs.access(target)
    return { ok: false as const, error: `「${name}」已经存在` }
  } catch {
    // 不存在才继续
  }
  try {
    if (kind === 'dir') await fs.mkdir(target)
    else await fs.writeFile(target, '', 'utf-8')
    return { ok: true as const, path: target }
  } catch (e) {
    return { ok: false as const, error: (e as Error).message }
  }
}

ipcMain.handle('fs:newFile', (_e, dir: string, name: string) => createEntry(dir, name, 'file'))
ipcMain.handle('fs:newDir', (_e, dir: string, name: string) => createEntry(dir, name, 'dir'))

// ---------- 重命名 / 删除 ----------
function checkName(name: string): string | null {
  if (!name) return '名称不能为空'
  if (name === '.' || name === '..' || INVALID_NAME.test(name)) return '名称不能包含 \\ / : * ? " < > | 这些字符'
  return null
}

ipcMain.handle('fs:rename', async (_e, oldPath: string, rawName: string) => {
  let name = rawName.trim()
  const invalid = checkName(name)
  if (invalid) return { ok: false as const, error: invalid }
  let isDir = false
  try {
    isDir = (await fs.stat(oldPath)).isDirectory()
  } catch (e) {
    return { ok: false as const, error: (e as Error).message }
  }
  // 文件没写后缀时，沿用原后缀，避免把 a.md 改成 a 之后编辑器不再识别
  if (!isDir && !extname(name)) {
    const ext = extname(oldPath)
    if (ext) name += ext
  }
  const target = join(dirname(oldPath), name)
  if (target === oldPath) return { ok: true as const, path: oldPath }
  if (basename(target) !== name) return { ok: false as const, error: '名称不合法' }
  try {
    await fs.access(target)
    return { ok: false as const, error: `「${name}」已经存在` }
  } catch {
    // 目标不存在才继续
  }
  try {
    await fs.rename(oldPath, target)
    return { ok: true as const, path: target }
  } catch (e) {
    return { ok: false as const, error: (e as Error).message }
  }
})

// 删到回收站，不做不可恢复的硬删除
ipcMain.handle('fs:delete', async (_e, p: string) => {
  try {
    await shell.trashItem(p)
    return { ok: true as const }
  } catch (e) {
    return { ok: false as const, error: (e as Error).message }
  }
})

// 默认工作目录：文档\inkmd，第一次用到时自动创建（没有打开任何文件夹时新建就落在这里）
ipcMain.handle('workspace:default', async () => {
  const dir = join(app.getPath('documents'), 'inkmd')
  await fs.mkdir(dir, { recursive: true })
  return dir
})

// 监听所有打开的标签对应的文件
ipcMain.handle('fs:watch', async (_e, paths: string[]) => {
  await watcher?.close()
  watcher = null
  if (!paths.length) return
  watcher = chokidar.watch(paths, { ignoreInitial: true })
  // change：普通写入；add：外部工具用「临时文件 + 改名」保存时只会发 add，不能漏
  const notify = (p: string) => {
    win?.webContents.send('file-changed', p)
  }
  watcher.on('change', notify)
  watcher.on('add', notify)
  watcher.on('unlink', notify)
})

// ---------- 崩溃恢复：未保存内容的会话快照 ----------
const sessionPath = () => join(app.getPath('userData'), 'session.json')

ipcMain.handle('session:save', async (_e, data: unknown) => {
  const p = sessionPath()
  const tmp = `${p}.tmp`
  await fs.mkdir(dirname(p), { recursive: true })
  await fs.writeFile(tmp, JSON.stringify(data), 'utf-8')
  await fs.rename(tmp, p)
})

ipcMain.handle('session:read', async () => {
  try {
    return JSON.parse(await fs.readFile(sessionPath(), 'utf-8'))
  } catch {
    return null
  }
})

ipcMain.handle('session:clear', async () => {
  await fs.unlink(sessionPath()).catch(() => {})
})

ipcMain.handle('dialog:confirmRestore', async (_e, count: number, at: number) => {
  const when = at ? new Date(at).toLocaleString('zh-CN', { hour12: false }) : ''
  const r = await dialog.showMessageBox(win!, {
    type: 'question',
    buttons: ['恢复', '丢弃'],
    defaultId: 0,
    cancelId: 1,
    title: '恢复未保存的内容',
    message: `发现 ${count} 个未保存的文档`,
    detail: `${when ? `上次记录时间：${when}\n` : ''}可能是上次没有正常退出。恢复后这些内容会作为未保存的标签打开，确认无误再保存。`
  })
  return r.response === 0
})

ipcMain.handle('autosave:get', () => autoSaveEnabled)

// 粘贴图片：存到 md 同级 assets/ 下，返回相对路径
ipcMain.handle('fs:saveImage', async (_e, docPath: string, data: ArrayBuffer, ext: string) => {
  const dir = join(dirname(docPath), 'assets')
  await fs.mkdir(dir, { recursive: true })
  const name = `image-${new Date().toISOString().replace(/[-:T.Z]/g, '').slice(0, 14)}-${Math.random().toString(36).slice(2, 6)}.${ext}`
  await fs.writeFile(join(dir, name), Buffer.from(data))
  return `assets/${name}`
})

// ---------- 导出 ----------
ipcMain.handle('export', async (_e, kind: 'html' | 'pdf', md: string, docPath: string | null) => {
  const base = docPath ? basename(docPath).replace(/\.(md|markdown)$/i, '') : 'untitled'
  const r = await dialog.showSaveDialog(win!, {
    defaultPath: join(docPath ? dirname(docPath) : app.getPath('documents'), `${base}.${kind}`),
    filters: [{ name: kind.toUpperCase(), extensions: [kind] }]
  })
  if (r.canceled || !r.filePath) return false
  const { html, missing } = await makeExportHtml(md, base, docPath)
  if (kind === 'html') {
    await fs.writeFile(r.filePath, html, 'utf-8')
  } else {
    const tmp = join(app.getPath('temp'), `inkmd-export-${randomUUID()}.html`)
    const pdfWin = new BrowserWindow({ show: false })
    try {
      await fs.writeFile(tmp, html, 'utf-8')
      await pdfWin.loadFile(tmp)
      await pdfWin.webContents.executeJavaScript('document.fonts.ready.then(() => undefined)')
      const pdf = await pdfWin.webContents.printToPDF({ printBackground: true, pageSize: 'A4' })
      await fs.writeFile(r.filePath, pdf)
    } finally {
      pdfWin.destroy()
      await fs.unlink(tmp).catch(() => {})
    }
  }
  shell.showItemInFolder(r.filePath)
  return { missing }
})

// 让 Windows 标题栏、菜单栏跟随软件主题（亮色时是白色标题栏，和 Typora 一致）
ipcMain.on('theme:set', (_e, t: string) => {
  const theme: ThemeId = (THEMES as readonly string[]).includes(t) ? (t as ThemeId) : 'github'
  nativeTheme.themeSource = theme === 'night' ? 'dark' : 'light'
  if (currentTheme !== theme) {
    currentTheme = theme
    buildMenu()
  }
  win?.setBackgroundColor(THEME_BG[theme])
})

ipcMain.handle('theme:system', () => (nativeTheme.shouldUseDarkColors ? 'dark' : 'light'))

ipcMain.on('app:setTitle', (_e, t: string) => win?.setTitle(t))
ipcMain.on('app:forceClose', () => {
  if (win) {
    ;(win as any).__forceClose = true
    win.close()
  }
})

// ---------- 软件内更新：用户点「立即更新」才下载，下完由用户点「重启安装」 ----------
autoUpdater.autoDownload = false
autoUpdater.autoInstallOnAppQuit = false

let updateState: 'idle' | 'checking' | 'downloading' | 'ready' = 'idle'
let installOnClose = false
let readyVersion = ''

function updateStatus(text: string) {
  win?.webContents.send('update-status', text)
}

function notesText(n: unknown): string {
  if (!n) return ''
  const raw = Array.isArray(n) ? n.map((x: any) => x.note ?? '').join('\n') : String(n)
  return raw.replace(/<[^>]+>/g, '').trim().slice(0, 500)
}

autoUpdater.on('download-progress', (p) => {
  win?.setProgressBar(p.percent / 100)
  updateStatus(`正在下载更新 ${Math.floor(p.percent)}%`)
})

async function askInstall(version: string) {
  updateState = 'ready'
  readyVersion = version
  win?.setProgressBar(-1)
  updateStatus(`新版本 v${version} 已下载`)
  const r = await dialog.showMessageBox(win!, {
    type: 'info',
    buttons: ['重启安装', '稍后'],
    defaultId: 0,
    cancelId: 1,
    title: '更新已就绪',
    message: `v${version} 已下载完成`,
    detail: '点「重启安装」会关闭 Inkmd 并安装新版本，未保存的文档会先询问你。选「稍后」可以在帮助菜单里再次安装。'
  })
  if (r.response === 0) {
    installOnClose = true
    win?.close() // 走正常关闭流程（未保存会提示），窗口真正关闭后再安装
  }
}

async function checkForUpdates(manual: boolean) {
  if (!app.isPackaged) {
    if (manual) dialog.showMessageBox(win!, { type: 'info', message: '开发模式下不检查更新' })
    return
  }
  if (updateState === 'downloading') {
    if (manual) dialog.showMessageBox(win!, { type: 'info', message: '正在下载更新，请稍候' })
    return
  }
  if (updateState === 'ready') {
    return askInstall(readyVersion)
  }
  if (updateState === 'checking') return
  updateState = 'checking'
  try {
    const res = await autoUpdater.checkForUpdates()
    const info = res?.updateInfo
    if (info && isNewer(info.version, app.getVersion())) {
      updateState = 'idle'
      const r = await dialog.showMessageBox(win!, {
        type: 'info',
        buttons: ['立即更新', '以后再说'],
        defaultId: 0,
        cancelId: 1,
        title: '发现新版本',
        message: `发现新版本 v${info.version}（当前 v${app.getVersion()}）`,
        detail: notesText(info.releaseNotes) || '点「立即更新」在软件内下载，下完后提示你重启安装。'
      })
      if (r.response !== 0) return
      updateState = 'downloading'
      updateStatus('正在下载更新…')
      await autoUpdater.downloadUpdate()
      await askInstall(info.version)
    } else {
      updateState = 'idle'
      if (manual) dialog.showMessageBox(win!, { type: 'info', message: `已是最新版本 v${app.getVersion()}` })
    }
  } catch (err) {
    const wasDownloading = updateState === 'downloading'
    updateState = 'idle'
    win?.setProgressBar(-1)
    updateStatus('')
    if (!manual && !wasDownloading) return
    const r = await dialog.showMessageBox(win!, {
      type: 'error',
      buttons: ['去下载页', '关闭'],
      defaultId: 0,
      cancelId: 1,
      message: wasDownloading ? '下载更新失败' : '检查更新失败',
      detail: String(err)
    })
    if (r.response === 0) shell.openExternal(RELEASES_PAGE)
  }
}

const RELEASES_PAGE = 'https://github.com/kxilong/inkmd/releases/latest'

function isNewer(latest: string, current: string) {
  const a = latest.replace(/^v/, '').split('.').map(Number)
  const b = current.split('.').map(Number)
  for (let i = 0; i < 3; i++) {
    if ((a[i] ?? 0) !== (b[i] ?? 0)) return (a[i] ?? 0) > (b[i] ?? 0)
  }
  return false
}

// Windows 任务栏分组标识，与 electron-builder 的 appId 保持一致；不设会让开发态窗口挂在 Electron 名下
if (process.platform === 'win32') app.setAppUserModelId('com.kxilong.inkmd')

app.whenReady().then(() => {
  protocol.handle('localfile', (req) => {
    const url = new URL(req.url)
    const p = decodeURIComponent(url.pathname.replace(/^\//, ''))
    return net.fetch(pathToFileURL(p).href)
  })
  createWindow()
  // 启动 3 秒后静默检查一次，有新版才弹窗
  if (app.isPackaged) setTimeout(() => checkForUpdates(false), 3000)
})
app.on('window-all-closed', () => {
  if (installOnClose) autoUpdater.quitAndInstall(true, true) // 静默安装后自动重新打开
  else app.quit()
})
