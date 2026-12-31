/** Pin the physical object during publication and private-tree collection. */
import koffi from 'koffi'
import { lstatSync } from 'node:fs'
import { toNamespacedPath } from 'node:path'
import { fileObjectId } from './file-storage.ts'
import { changedWorkspace } from './workspace-files.ts'

function windows() {
  if (process.platform!=='win32' || process.arch!=='x64') throw Error('当前平台无法提供已验证的句柄保护，候选保留。')
  const lib=koffi.load('kernel32.dll')
  return {
    open:lib.func('intptr_t __stdcall CreateFileW(str16, uint32_t, uint32_t, void *, uint32_t, uint32_t, void *)'),
    close:lib.func('int __stdcall CloseHandle(intptr_t)'),
    move:lib.func('int __stdcall SetFileInformationByHandle(intptr_t, uint32_t, void *, uint32_t)'),
    last:lib.func('uint32_t __stdcall GetLastError()'),
  }
}
let native:ReturnType<typeof windows>|undefined
export function pin(path:string,object:string,move:boolean,directory:boolean) {
  const api=native??=windows()
  // Metadata-only handles do not enforce a sharing conflict on file writes or replacement.
  const h=api.open(toNamespacedPath(path),move?0x10080:directory?0x80:0x81,directory?3:1,null,3,0x02200000,null)
  if (Number(h)===-1 || !h) {
    const win32Code=api.last()
    throw Object.assign(Error('无法锁定工作区对象，已停止。Windows '+win32Code), { win32Code })
  }
  try {
    const s=lstatSync(path)
    if (s.isSymbolicLink() || directory!==s.isDirectory() || !directory && (!s.isFile() || s.nlink!==1) ||
      fileObjectId(path)!==object) throw changedWorkspace()
  } catch (error) { api.close(h); throw error }
  return {
    close:()=>api.close(h),
    remove:()=>{
      if (!move || !api.move(h,4,Buffer.from([1]),1)) throw changedWorkspace()
    },
    rename:(dest:string)=>{
      if (!move) throw changedWorkspace()
      const name=Buffer.from(toNamespacedPath(dest),'utf16le'), info=Buffer.alloc(24+name.length)
      // FILE_RENAME_INFO x64. ReplaceIfExists=false, RootDirectory=NULL.
      info.writeUInt32LE(name.length,16)
      name.copy(info,20)
      if (!api.move(h,3,info,info.length)) throw Error('目标已存在或不支持安全发布。Windows '+api.last())
    },
  }
}
