/** Query-only supervision. A job has no limits and never terminates its members. */
import koffi from 'koffi'
import { lstatSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

function loadKernel() {
  const k = koffi.load('kernel32.dll')
  return {
    open: k.func('intptr_t __stdcall OpenProcess(uint32_t, int, uint32_t)'),
    close: k.func('int __stdcall CloseHandle(intptr_t)'),
    times: k.func('int __stdcall GetProcessTimes(intptr_t, void *, void *, void *, void *)'),
    image: k.func('int __stdcall QueryFullProcessImageNameW(intptr_t, uint32_t, void *, void *)'),
    system: k.func('uint32_t __stdcall GetSystemDirectoryW(void *, uint32_t)'),
    create: k.func('intptr_t __stdcall CreateJobObjectW(void *, str16)'),
    find: k.func('intptr_t __stdcall OpenJobObjectW(uint32_t, int, str16)'),
    assign: k.func('int __stdcall AssignProcessToJobObject(intptr_t, intptr_t)'),
    query: k.func('int __stdcall QueryInformationJobObject(intptr_t, int, void *, uint32_t, void *)'),
    error: k.func('uint32_t __stdcall GetLastError()'),
  }
}
let kernel: ReturnType<typeof loadKernel> | undefined
const name = (id: string) => 'Local\\AGENTS.Resource.' + id
export interface ProcessTree { count(): number | undefined; idle(pid: number): boolean; close(): void }

/** Windows may attach its console host before the child receives its first message.
 * Only the OS-resolved system image can accompany an authenticated idle resident.
 * A process named conhost.exe in a project directory remains an ordinary writer. */
function consoleHost(pid: number) {
  const k = kernel!, proc = k.open(0x1000, 0, pid)
  if (!proc) return false
  try {
    const system = Buffer.alloc(65536), path = Buffer.alloc(65536), size = Buffer.alloc(4)
    const length = k.system(system, system.length / 2)
    if (!length || length >= system.length / 2) return false
    size.writeUInt32LE(path.length / 2)
    if (!k.image(proc, 0, path, size)) return false
    const expected = join(system.toString('utf16le', 0, length * 2), 'conhost.exe')
    return path.toString('utf16le', 0, size.readUInt32LE() * 2).toLowerCase() === expected.toLowerCase()
  } finally { k.close(proc) }
}
function tree(handle: number): ProcessTree {
  let closed = false
  return {
    count() {
      if (closed) return
      const info = Buffer.alloc(48) // JOBOBJECT_BASIC_ACCOUNTING_INFORMATION.ActiveProcesses
      if (kernel!.query(handle, 1, info, info.length, null)) return info.readUInt32LE(40)
    },
    idle(pid) {
      if (closed) return false
      const width = koffi.sizeof('uintptr_t'), info = Buffer.alloc(8 + 2 * width)
      if (!kernel!.query(handle, 3, info, info.length, null)) return false
      const count = info.readUInt32LE(0)
      if (count < 1 || count > 2 || count !== info.readUInt32LE(4)) return false
      const members = Array.from({ length: count }, (_, i) => width === 8
        ? Number(info.readBigUInt64LE(8 + i * 8)) : info.readUInt32LE(8 + i * 4))
      return members.includes(pid) && members.every(member => member === pid || consoleHost(member))
    },
    close() { if (!closed) { closed = true; kernel!.close(handle) } },
  }
}

export function observeTree(instance: string): ProcessTree | undefined {
  const k = kernel ??= loadKernel()
  const handle = k.find(4, 0, name(instance)) // JOB_OBJECT_QUERY
  if (handle) return tree(handle)
}

export function trackTree(instance: string, pid: number): { birth?: string; job?: ProcessTree } {
  if (process.platform !== 'win32') return {}
  try {
    const k = kernel ??= loadKernel()
    // Only called for a ChildProcess owned by this runtime. SET_QUOTA and TERMINATE
    // are required by AssignProcessToJobObject even for jobs without any limits.
    const proc = k.open(0x1101, 0, pid)
    if (!proc) return {}
    try {
      const born = Buffer.alloc(8)
      if (!k.times(proc, born, Buffer.alloc(8), Buffer.alloc(8), Buffer.alloc(8))) return {}
      const birth = born.readBigUInt64LE().toString()
      const handle = k.create(null, name(instance))
      if (!handle) return { birth }
      if (k.error() === 183 || !k.assign(handle, proc)) { k.close(handle); return { birth } }
      return { birth, job: tree(handle) }
    } finally { k.close(proc) }
  } catch { return {} }
}

export function processBirth(pid: number) {
  if (process.platform !== 'win32' || !Number.isSafeInteger(pid) || pid <= 0 || pid > 0x7fffffff) return
  try {
    const k = kernel ??= loadKernel()
    const proc = k.open(0x1000, 0, pid)
    if (!proc) return
    try {
      const born = Buffer.alloc(8)
      if (k.times(proc, born, Buffer.alloc(8), Buffer.alloc(8), Buffer.alloc(8))) return born.readBigUInt64LE().toString()
    } finally { k.close(proc) }
  } catch { /* Keep the lease when the OS cannot disclose the original process. */ }
}

export type Witness = { root: string; instance: string; nonce: string }
const marker = (proof: Witness) => join(proof.root, 'resource-exit-' + proof.instance + '.proof')
export function proveEmpty(proof: Witness) {
  if (realpathSync.native(proof.root) !== proof.root) return
  writeFileSync(marker(proof), proof.nonce, { flag: 'wx', mode: 0o600, flush: true })
}
export function hasProof(proof: Witness) {
  try {
    if (!/^[0-9a-f-]{36}$/.test(proof.instance) || !/^[0-9a-f-]{36}$/.test(proof.nonce)) return false
    const path = marker(proof), file = lstatSync(path)
    return file.isFile() && file.nlink === 1 && file.size === proof.nonce.length &&
      realpathSync.native(path) === path && readFileSync(path, 'utf8') === proof.nonce
  } catch { return false }
}
