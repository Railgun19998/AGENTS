/** Create private SQLite state without changing ACLs on pre-existing operator directories. */
import { existsSync, mkdirSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import koffi from 'koffi'

function windowsSecurity() {
  const adv = koffi.load('advapi32.dll'), kernel = koffi.load('kernel32.dll')
  const open = adv.func('int __stdcall OpenProcessToken(intptr_t, uint32_t, _Out_ void **)')
  const info = adv.func('int __stdcall GetTokenInformation(void *, int, void *, uint32_t, _Out_ uint32_t *)')
  const restricted = adv.func('int __stdcall IsTokenRestricted(void *)')
  const convert = adv.func('int __stdcall ConvertSidToStringSidW(void *, _Out_ void **)')
  const descriptor = adv.func('int __stdcall ConvertStringSecurityDescriptorToSecurityDescriptorW(str16, uint32_t, _Out_ void **, void *)')
  const free = kernel.func('void * __stdcall LocalFree(void *)')
  const close = kernel.func('int __stdcall CloseHandle(intptr_t)')
  const attributes = koffi.struct({ length: 'uint32_t', descriptor: 'void *', inherit: 'int' })
  const createDir = kernel.func('int __stdcall CreateDirectoryW(str16, void *)')
  const createFile = kernel.func('intptr_t __stdcall CreateFileW(str16, uint32_t, uint32_t, void *, uint32_t, uint32_t, void *)')
  const lastError = kernel.func('uint32_t __stdcall GetLastError()')
  const handle = [null]
  if (!open(-1, 8, handle)) throw new Error('Cannot query Windows state owner')
  const sid = (kind: number) => {
    const buffer = Buffer.alloc(512), ptr = [null]
    // TOKEN_USER starts with SID_AND_ATTRIBUTES. TOKEN_GROUPS starts with an aligned count.
    if (!info(handle[0], kind, buffer, buffer.length, [0]) || (kind === 28 && buffer.readUInt32LE() !== 1)
      || !convert(koffi.decode(buffer, kind === 1 ? 0 : koffi.sizeof('void *'), 'void *'), ptr))
      throw new Error('Cannot identify Windows state owner')
    try { return koffi.decode.string16(ptr[0]) } finally { free(ptr[0]) }
  }
  const owners: string[] = []
  try {
    owners.push(sid(1))
    // A restricted token needs a second access check. This unique logon SID belongs to this user's session only.
    if (restricted(handle[0])) {
      const logon = sid(28)
      if (!/^S-1-5-5-\d+-\d+$/.test(logon)) throw new Error('Unexpected logon SID')
      owners.push(logon)
    }
  } finally { close(handle[0]) }
  return (path: string, directory: boolean) => {
    const ptr = [null], acl = 'D:P' + owners.map(id => '(A;' + (directory ? 'OICI' : '') + ';FA;;;' + id + ')').join('')
    if (!descriptor(acl, 1, ptr, null)) throw new Error('Cannot prepare Windows state ACL')
    try {
      const sa = Buffer.alloc(koffi.sizeof(attributes))
      koffi.encode(sa, attributes, { length: sa.length, descriptor: ptr[0], inherit: 0 })
      if (directory) {
        if (!createDir(path, sa) && lastError() !== 183) throw new Error('Cannot create private Windows state directory')
      } else {
        // CREATE_NEW only. Never truncate a database opened concurrently by another Store.
        const file = createFile(path, 0x40000000, 3, sa, 1, 0x80, null)
        if (file !== -1 && file !== -1n) close(file)
        else if (lastError() !== 80) throw new Error('Cannot create private Windows database')
      }
    } finally { free(ptr[0]) }
  }
}
let create: ReturnType<typeof windowsSecurity> | undefined
export function prepareWindowsState(path: string) {
  const file = resolve(path), dir = dirname(file)
  if (existsSync(file)) return
  const createPrivate = create ??= windowsSecurity()
  if (!existsSync(dir)) {
    mkdirSync(dirname(dir), { recursive: true })
    createPrivate(dir, true)
  }
  createPrivate(file, false)
}
