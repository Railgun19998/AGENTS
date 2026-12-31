import { createHash } from 'node:crypto'
import { closeSync, openSync, readSync } from 'node:fs'
import { locateFile } from './file-storage.ts'
import type { Workspace, WorkspaceManifest } from './workspace-store.ts'

type Entry = WorkspaceManifest[string]
export type Conflict = {
  path: string; source: string; reason: 'overlap'|'binary'|'delete-edit'|'identity'|'unauthorized'|'rename'|'type'|'added'|'drift'
  /** Bind any later decision to what the merge actually compared. null means absent. */
  observed: { original: Entry | null; proposed: Entry | null; target: Entry | null }
  /** One set per conflict batch. A deleted source alone cannot identify a rename. */
  endpoints?: { source: string; path: string; original: Entry | null; proposed: Entry | null; target: Entry | null }[]
}
export const bytesHash = (data: Buffer) => createHash('sha256').update(data).digest('hex')
export const sameEntry = (a?: Entry, b?: Entry) => a === b || !!a && !!b && a.kind === b.kind && a.mode === b.mode &&
  (a.kind === 'directory' || a.sha256 === b.sha256 && a.bytes === b.bytes)
export const changesBetween = (a: WorkspaceManifest, b: WorkspaceManifest) =>
  [...new Set([...Object.keys(a), ...Object.keys(b)])].filter(k => !sameEntry(a[k], b[k])).sort()

/** Git merges contents. Cross-writer moves and replaced filesystem objects
 * also need review when Git would silently infer an intent from equal bytes. */
export function checkMergeEndpoints(w:Workspace,original:WorkspaceManifest,after:WorkspaceManifest,paths:string[],
  moved:Record<string,string>, touched:Set<string>) {
  const base=w.baseline
  const created=new Map<string,string[]>()
  const origins=new Map(Object.entries(moved).map(([from,to])=>[to,from]))
  for (const path of paths) {
    const entry=after[path]
    if (base[path] || entry?.kind!=='file') continue
    const names=created.get(entry.sha256) ?? []
    names.push(path)
    created.set(entry.sha256,names)
  }
  const reject=(path:string,reason:Conflict['reason'])=>({paths:[path],reason})
  for (const path of paths) {
    const before=base[path], next=after[path]
    if (!w.source) {
      // A completed editor save can replace a file before integration starts.
      // Pin the new identity for publication. A same-byte swap or changed
      // ancestor still needs review, even though Git sees the same tree.
      const parts=path.split('/')
      while (parts.length) {
        const name=parts.join('/'), old=base[name], now=original[name]
        const savedEdit=name===path && old?.kind==='file' && next?.kind==='file' && now?.kind==='file' &&
          old.sha256!==now.sha256 && old.mode===now.mode && old.mode===next.mode
        if (old && (now && old.objectId!==now.objectId && !savedEdit || name!==path && !now))
          return reject(path,'identity')
        parts.pop()
      }
    }
    if (before && next && before.kind!==next.kind) return reject(path,'type')
    if (next && moved[path] && !w.source) return reject(path,'rename')
    if (!next && before?.kind==='file') {
      const matches=created.get(before.sha256) ?? [], dest=matches[0]
      if (matches.length>1 || moved[path] && moved[path]!==dest ||
          dest && origins.has(dest) && origins.get(dest)!==path ||
          dest && !w.source && moved[path]!==dest && (touched.has(path) || !sameEntry(before,original[path])) ||
          !dest && created.size && touched.has(path) && !w.source) return reject(path,'rename')
      if (dest) { moved[path]=dest; origins.set(dest,path) }
    }
  }
  for (const path of paths) touched.add(path)
}

/** Classify an already rejected Git merge for the conflict review UI. */
export function conflictReason(w:Workspace,{path,observed:{proposed,target}}:Conflict):Conflict['reason'] {
  const before=w.baseline[path]
  if (!before) return 'added'
  if (!proposed || !target) return 'delete-edit'
  if (before.kind!=='file' || proposed.kind!=='file' || target.kind!=='file') return 'type'
  const fd=openSync(locateFile(w.directory,path).path,'r')
  try {
    const sample=Buffer.allocUnsafe(8000)
    return sample.subarray(0,readSync(fd,sample)).includes(0) ? 'binary' : 'overlap'
  } finally { closeSync(fd) }
}
