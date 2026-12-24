/** Reject personal/container roots before a scope is saved. Runtime symlink checks remain an M2 gate. */
import { realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { win32 } from 'node:path'
import koffi from 'koffi'

export function localFolderPath(value: string): boolean {
  return /^[a-zA-Z]:[\\/]/.test(value) && !/[<>"|?*\x00-\x1f]/.test(value) && !value.slice(2).includes(':')
}

let documents: string | undefined
/** Use Windows' current Documents location, including redirection to another local drive or OneDrive. */
export function documentsDirectory(): string {
  if (documents) return documents
  if (process.platform === 'win32') {
    try {
      const getFolderPath = koffi.load('shell32.dll').func('int32_t __stdcall SHGetFolderPathW(void *, int, void *, uint32_t, void *)')
      const buffer = Buffer.alloc(260 * 2)
      if (getFolderPath(null, 5 /* CSIDL_PERSONAL */, null, 0, buffer) === 0) {
        const path = buffer.toString('utf16le').split('\0')[0]!
        if (localFolderPath(path)) documents = realpathSync(path)
      }
    } catch { /* Fall back to the conventional location when the shell is unavailable. */ }
  }
  return documents ??= win32.join(homedir(), 'Documents')
}

export function allowsProjectChildren(value: string): boolean {
  if (!localFolderPath(value)) return false
  const path = win32.resolve(value).toLowerCase()
  const appData = win32.join(homedir(), 'AppData').toLowerCase()
  return path !== appData && !path.startsWith(appData + '\\')
}

export function projectDirectory(value: string): boolean {
  if (!allowsProjectChildren(value)) return false
  const path = win32.resolve(value).replace(/[\\/]+$/, '').toLowerCase()
  if (/^[a-z]:$/.test(path)) return false
  const home = win32.resolve(homedir()).toLowerCase()
  const roots = ['c:\\users', home, documentsDirectory().toLowerCase(), ...['Desktop', 'Documents', 'Downloads', 'Pictures', 'Music', 'Videos', 'OneDrive']
    .map(name => win32.join(home, name).toLowerCase())]
  return !roots.includes(path)
}
