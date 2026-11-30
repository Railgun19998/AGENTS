/** Discover existing environments and validate the exact environment frozen in an execution envelope. */
import { execFile } from 'node:child_process'
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, delimiter, isAbsolute, join, posix, win32 } from 'node:path'
import { z } from 'zod'
import { ClusterError, type EnvironmentCatalog, type ProjectEnvironment } from './model.ts'

const absolute = z.string().trim().min(1).max(1024).refine(isAbsolute, '需要绝对路径')
export const ProjectEnvironmentSchema = z.discriminatedUnion('kind', [z.object({ kind: z.literal('local') }).strict(),
  z.object({ kind: z.literal('conda'), executable: absolute, prefix: absolute }).strict(),
  z.object({ kind: z.literal('docker'), executable: absolute, container_id: z.string().regex(/^[a-f0-9]{64}$/),
    directory: z.string().min(1).max(1024).refine(value => value.startsWith('/') && posix.normalize(value) === value && !/[\x00-\x1f]/.test(value), '需要容器内绝对路径') }).strict(),
])
export function environmentLabel(environment?: ProjectEnvironment): string {
  return !environment || environment.kind === 'local' ? '本机默认环境' : environment.kind === 'conda'
    ? `Conda · ${environment.prefix}` : `Docker · ${environment.container_id.slice(0, 12)} · ${environment.directory}`
}
export function environmentCli(kind: 'conda' | 'docker'): string | undefined {
  const candidates = [process.env[kind === 'conda' ? 'CONDA_EXE' : 'DOCKER_EXE']]
  for (const directory of (process.env.PATH ?? '').split(delimiter)) candidates.push(join(directory, process.platform === 'win32' ? `${kind}.exe` : kind))
  if (kind === 'conda') {
    let prefixes: string[] = []
    try { prefixes = readFileSync(join(homedir(), '.conda', 'environments.txt'), 'utf8').split(/\r?\n/).filter(Boolean) } catch { /* Optional Conda registry. */ }
    for (const prefix of [...prefixes, join(homedir(), 'miniconda3'), join(homedir(), 'anaconda3'), join(process.env.ProgramData ?? 'C:\\ProgramData', 'miniconda3')])
      candidates.push(join(prefix, process.platform === 'win32' ? 'Scripts/conda.exe' : 'bin/conda'))
  } else if (process.platform === 'win32') candidates.push(join(process.env.ProgramFiles ?? 'C:\\Program Files', 'Docker/Docker/resources/bin/docker.exe'))
  return candidates.find((path): path is string => !!path && isAbsolute(path) && existsSync(path) && statSync(path).isFile())
}
export async function environmentOutput(binary: string, args: string[], signal?: AbortSignal): Promise<string> {
  return new Promise((yes, no) => execFile(binary, args, { windowsHide: true, timeout: 10000, maxBuffer: 1024 * 1024, signal }, (error, stdout) => {
    if (error) no(new ClusterError(409, 'environment_unavailable', '环境查询失败；请检查 Conda / Docker 是否可用，Docker 服务是否启动。'))
    else yes(stdout)
  }))
}
interface ContainerInfo { id: string; platform: string; running: boolean; paused: boolean; network: string; privileged: boolean; readonly: boolean;
  mounts: { Type: string; Source: string; Destination: string; RW: boolean }[] }
const INSPECT = '{"id":{{json .Id}},"platform":{{json .Platform}},"running":{{json .State.Running}},"paused":{{json .State.Paused}},"network":{{json .HostConfig.NetworkMode}},"privileged":{{json .HostConfig.Privileged}},"readonly":{{json .HostConfig.ReadonlyRootfs}},"mounts":{{json .Mounts}}}'
async function inspect(binary: string, id: string, signal?: AbortSignal): Promise<ContainerInfo> {
  return JSON.parse(await environmentOutput(binary, ['inspect', '--type', 'container', '--format', INSPECT, id], signal))
}
function hostPath(path: string): string {
  return win32.normalize(path.replace(/^\/(?:run\/desktop\/mnt\/host|host_mnt)\/([a-z])\//i, '$1:/')).toLowerCase()
}
/** Require an exact bind of this project's root; never infer a workspace from an unrelated volume. */
export function containerProjectDirectory(info: ContainerInfo, directory: string): string | undefined {
  return info.mounts.find(mount => mount.Type === 'bind' && hostPath(mount.Source) === hostPath(directory))?.Destination
}
export async function environmentCatalog(directory?: string): Promise<EnvironmentCatalog> {
  const conda = environmentCli('conda'), docker = environmentCli('docker')
  const result: EnvironmentCatalog = { conda: { available: false, detail: '未找到 Conda。', environments: [] },
    docker: { available: false, detail: '未找到 Docker。', containers: [] } }
  const checks = await Promise.allSettled([
    (async () => {
      if (!conda) return
      const value = JSON.parse(await environmentOutput(conda, ['env', 'list', '--json']))
      result.conda = { available: true, detail: '', environments: value.envs.filter((prefix: string) => existsSync(join(prefix, 'conda-meta')))
        .map((prefix: string) => ({ label: `${basename(prefix)} · ${prefix}`, value: { kind: 'conda', executable: realpathSync(conda), prefix: realpathSync(prefix) } })) }
    })(),
    (async () => {
      if (!docker) return
      const lines = (await environmentOutput(docker, ['ps', '--no-trunc', '--format', '{{json .}}'])).trim().split(/\r?\n/).filter(Boolean).slice(0, 100)
      const containers = await Promise.all(lines.map(async line => {
        const value = JSON.parse(line), info = await inspect(docker, value.ID)
        const path = directory && containerProjectDirectory(info, directory)
        return !path || info.platform !== 'linux' || !info.running || info.paused ? [] : [{ label: `${value.Names} · ${value.Image} · ${path}`,
          value: { kind: 'docker' as const, executable: realpathSync(docker), container_id: info.id, directory: path } }]
      }))
      result.docker = { available: true, detail: directory ? '仅列出已运行且绑定此项目文件夹的 Linux 容器。' : '请先选择项目文件夹。', containers: containers.flat() }
    })(),
  ])
  checks.forEach((check, index) => { if (check.status === 'rejected') result[index ? 'docker' : 'conda'].detail = check.reason instanceof Error ? check.reason.message : '环境查询失败，请重试。' })
  return result
}
/** Check again immediately before launch. No local fallback, install, start or container mutation. */
export async function verifyEnvironment(environment: ProjectEnvironment | undefined, directory: string, readOnly: boolean, network: boolean, signal?: AbortSignal): Promise<void> {
  if (!environment || environment.kind === 'local') return
  if (!existsSync(environment.executable)) throw new ClusterError(409, 'environment_missing', '所选环境的 Conda / Docker 入口已不存在，请重新选择环境。')
  if (environment.kind === 'conda') {
    if (!existsSync(join(environment.prefix, 'conda-meta')) || realpathSync(environment.prefix) !== environment.prefix)
      throw new ClusterError(409, 'environment_missing', '所选 Conda 环境已不存在或路径发生变化。')
    return
  }
  const info = await inspect(environment.executable, environment.container_id, signal)
  if (info.id !== environment.container_id || info.platform !== 'linux' || !info.running || info.paused || containerProjectDirectory(info, directory) !== environment.directory)
    throw new ClusterError(409, 'container_workspace', '所选容器已停止、暂停或项目挂载发生变化；未执行。')
  if (info.privileged || info.mounts.some(mount => mount.Type === 'bind' ? hostPath(mount.Source) !== hostPath(directory) : mount.Type !== 'tmpfs'))
    throw new ClusterError(409, 'container_scope', '请选择非特权且只绑定当前项目文件夹的容器。')
  const projectMount = info.mounts.find(mount => mount.Destination === environment.directory)!
  if (readOnly ? !info.readonly || info.mounts.some(mount => mount.RW && !(mount.Type === 'tmpfs' && mount.Destination === '/tmp')) : !projectMount.RW)
    throw new ClusterError(409, 'container_permissions', readOnly ? '只读执行需要只读根文件系统和只读挂载。' : '项目在容器中为只读挂载。')
  if (!network && info.network !== 'none') throw new ClusterError(409, 'container_network', '未授权工具联网；请选择 network=none 的容器，或重新确认网络权限。')
  await environmentOutput(environment.executable, ['exec', environment.container_id, 'sh', '-c', 'command -v setsid >/dev/null && command -v sh >/dev/null && test -w /tmp'], signal)
}
