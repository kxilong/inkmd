import { contextBridge, ipcRenderer, webUtils } from 'electron'

import type { FolderSearchResult } from '../shared/folder-search'

const api = {
  openFileDialog: (): Promise<string | null> => ipcRenderer.invoke('dialog:openFile'),
  openFolderDialog: (title?: string): Promise<string | null> => ipcRenderer.invoke('dialog:openFolder', title),
  saveAsDialog: (p?: string): Promise<string | null> => ipcRenderer.invoke('dialog:saveAs', p),
  confirmDiscard: (): Promise<'save' | 'discard' | 'cancel'> => ipcRenderer.invoke('dialog:confirmDiscard'),
  readFile: (p: string): Promise<{ content: string; revision: string } | null> => ipcRenderer.invoke('fs:read', p),
  writeFile: (p: string, c: string, expectedRevision: string | null): Promise<{ ok: true; revision: string } | { ok: false }> =>
    ipcRenderer.invoke('fs:write', p, c, expectedRevision),
  readTree: (dir: string) => ipcRenderer.invoke('fs:tree', dir),
  searchFolder: (dir: string, query: string): Promise<FolderSearchResult> => ipcRenderer.invoke('fs:searchFolder', dir, query),
  newFile: (dir: string, name: string): Promise<{ ok: boolean; path?: string; error?: string }> =>
    ipcRenderer.invoke('fs:newFile', dir, name),
  newFolder: (dir: string, name: string): Promise<{ ok: boolean; path?: string; error?: string }> =>
    ipcRenderer.invoke('fs:newDir', dir, name),
  defaultWorkspace: (): Promise<string> => ipcRenderer.invoke('workspace:default'),
  renameEntry: (p: string, name: string): Promise<{ ok: boolean; path?: string; error?: string }> =>
    ipcRenderer.invoke('fs:rename', p, name),
  deleteEntry: (p: string): Promise<{ ok: boolean; error?: string }> => ipcRenderer.invoke('fs:delete', p),
  watch: (paths: string[]) => ipcRenderer.invoke('fs:watch', paths),
  saveImage: (docPath: string, data: ArrayBuffer, ext: string): Promise<string> =>
    ipcRenderer.invoke('fs:saveImage', docPath, data, ext),
  exportDoc: (kind: 'html' | 'pdf', md: string, docPath: string | null): Promise<false | { missing: number }> =>
    ipcRenderer.invoke('export', kind, md, docPath),
  setTheme: (t: string) => ipcRenderer.send('theme:set', t),
  systemTheme: (): Promise<'dark' | 'light'> => ipcRenderer.invoke('theme:system'),
  pathForFile: (f: File): string => webUtils.getPathForFile(f),
  setTitle: (t: string) => ipcRenderer.send('app:setTitle', t),
  forceClose: () => ipcRenderer.send('app:forceClose'),
  // 自动保存开关（主进程持有状态，菜单勾选与渲染进程共用）
  autoSaveState: (): Promise<boolean> => ipcRenderer.invoke('autosave:get'),
  // 崩溃恢复：未保存内容定时快照到 userData/session.json
  saveSession: (data: unknown): Promise<void> => ipcRenderer.invoke('session:save', data),
  readSession: (): Promise<{ at?: number; activeIndex?: number; tabs?: { path: string | null; content: string; diskRevision?: string | null }[] } | null> =>
    ipcRenderer.invoke('session:read'),
  clearSession: (): Promise<void> => ipcRenderer.invoke('session:clear'),
  confirmRestore: (count: number, at: number): Promise<boolean> => ipcRenderer.invoke('dialog:confirmRestore', count, at),
  on: (ch: 'menu' | 'open-path' | 'file-changed' | 'request-close' | 'update-status' | 'autosave', cb: (arg?: any) => void) =>
    ipcRenderer.on(ch, (_e, arg) => cb(arg))
}

contextBridge.exposeInMainWorld('api', api)
export type Api = typeof api
