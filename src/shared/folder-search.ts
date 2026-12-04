export type FolderSearchHit = {
  path: string
  relativePath: string
  line: number
  offset: number
  revision: string
  before: string
  match: string
  after: string
  previousText: boolean
  followingText: boolean
}

export type FolderSearchResult = { hits: FolderSearchHit[]; limited: boolean; skipped: number }
