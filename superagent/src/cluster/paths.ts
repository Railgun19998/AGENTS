/** Reject personal/container roots before a scope is saved. Runtime symlink checks remain an M2 gate. */
import { homedir } from 'node:os'
import { win32 } from 'node:path'
export function projectDirectory(value: string): boolean {
  if (!/^[a-zA-Z]:[\\/]/.test(value) || /[<>"|?*\x00-\x1f]/.test(value) || value.slice(2).includes(':')) return false
  const path = win32.resolve(value).replace(/[\\/]+$/, '').toLowerCase()
  if (/^[a-z]:$/.test(path)) return false
  const home = win32.resolve(homedir()).toLowerCase()
  const roots = ['c:\\users', home, ...['Desktop', 'Documents', 'Downloads', 'Pictures', 'Music', 'Videos', 'OneDrive', 'AppData']
    .map(name => win32.join(home, name).toLowerCase())]
  return !roots.includes(path) && !path.startsWith(`${win32.join(home, 'AppData').toLowerCase()}\\`)
}
