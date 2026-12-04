import { promises as fs } from 'node:fs'
import { extname, join, relative } from 'node:path'
import { normalizeMd } from '../shared/markdown'
import type { FolderSearchResult } from '../shared/folder-search'
import { fileRevision } from './file-revision'

const MAX_HITS = 300

export async function searchFolder(root: string, query: string, extensions: string[], signal: AbortSignal): Promise<FolderSearchResult> {
  const result: FolderSearchResult = { hits: [], limited: false, skipped: 0 }
  if (!query) return result
  const pattern = new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'giu')
  const directories = [root]
  while (directories.length && !signal.aborted) {
    const dir = directories.pop()!
    const entries = await fs.readdir(dir, { withFileTypes: true }).catch(err => {
      if (dir === root) throw err
      result.skipped++
      return []
    })
    entries.sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'))
    const subdirs: string[] = []
    for (const entry of entries) {
      if (signal.aborted) return result
      if (entry.name.startsWith('.') || entry.name === 'node_modules') continue
      const file = join(dir, entry.name)
      if (entry.isDirectory()) {
        subdirs.push(file)
        continue
      }
      if (!entry.isFile() || !extensions.includes(extname(entry.name).toLowerCase())) continue
      const data = await fs.readFile(file).catch(() => {
        result.skipped++
        return null
      })
      if (data === null) continue
      const relativePath = relative(root, file)
      const raw = data.toString('utf8').replace(/\r\n?/g, '\n')
      const text = normalizeMd(raw)
      const omittedLines = raw.slice(0, raw.length - text.length).split('\n').length - 1
      const lines = text.split('\n')
      let revision: string | undefined
      let offset = 0
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i]
        for (const match of line.matchAll(pattern)) {
          if (result.hits.length === MAX_HITS) {
            result.limited = true
            return result
          }
          const start = match.index
          const end = start + match[0].length
          const before = line.slice(Math.max(0, start - 36), start)
          const after = line.slice(end, end + 52)
          revision ??= fileRevision(data)
          result.hits.push({ path: file, relativePath, line: omittedLines + i + 1, offset: offset + start, revision,
            before, match: match[0], after, previousText: start > before.length, followingText: end + after.length < line.length })
        }
        offset += line.length + 1
      }
    }
    directories.push(...subdirs.reverse())
  }
  return result
}
