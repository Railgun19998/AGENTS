/** Meeting experiments use the host sandbox. Native investigation stays read-only. */
import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { z } from 'zod'
import { AgentsTools } from '../executor/adapters/dsh-runtime.ts'
import { condaShellCommand } from '../executor/adapters/environment-process.ts'
import { verifyEnvironment } from './project-environment.ts'
import type { ProjectEnvironment } from './model.ts'
import { redactText, redactValue } from './redaction.ts'

export const MeetingCheckSchema = z.object({
  action: z.literal('meeting_test'),
  description: z.string().trim().min(1).max(240),
  command: z.string().trim().min(1).max(6000).regex(/^[^\x00-\x08\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]+$/),
}).strict()
export type MeetingCheck = z.infer<typeof MeetingCheckSchema>
export function recoveryCheck(input: MeetingCheck, output: Awaited<ReturnType<typeof runMeetingCheck>>, secrets: string[]) {
  const stream = (value?: { text: string; truncated: boolean }) => value && ({
    text: redactText(value.text, { secrets }).slice(0, 2000), truncated: value.truncated || value.text.length > 2000,
  })
  return { command: redactText(input.command, { secrets }).slice(0, 160), status: output.status, message: output.message,
    exit_code: output.exit_code ?? null, stdout: stream(output.stdout), stderr: stream(output.stderr) }
}
export type CheckView = {
  kind: 'read'
  id: string
  path: string
  range: string
  description: string
  state: 'pending'
} | {
  kind?: 'test'
  id: string
  description: string
  command: string
  directory: string
  shell: string
  state: 'review' | 'pending' | 'running'
}
export const checkShell = process.platform === 'win32' ? 'PowerShell' : 'Bash'
export const CHECK_DESCRIPTION = '提供 description 和 command，得到结果后继续讨论。仅按用户授权运行项目测试、构建、诊断或短时启动本地服务并在同一命令中验证和停止。禁止修改正式源码、破坏数据、安装、发布、访问凭据或生产系统、启动其他 Agent、绕过沙箱或遗留后台进程。项目只读，临时脚本、构建输出及缓存放到环境变量 AGENTS_TEST_DIR 指向的独立目录，每条命令结束即清理。命令和结果仅供验证，不构成正式验收。检查退出码、超时及截断，拒绝后不得换方式重试。'
export const CHECK_PROTOCOL = `需要实际验证时可先返回宿主动作 ${MeetingCheckSchema.shape.action.value}，${CHECK_DESCRIPTION}`
export const checkLimit = 120000

const samePath = (a: string, b: string) => process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b

export function safeCheck(input: MeetingCheck, secrets: readonly string[]): boolean {
  return [input.command, input.description].every(s => redactText(s, { secrets }) === s)
}

export function checkDiagnostic(stderr: string) {
  if (/\bpnpm\b/i.test(stderr) && /CommandNotFoundException|not recognized|not found|无法将|无法识别/i.test(stderr))
    return '当前沙箱或 Conda 环境无法解析 pnpm。请核对该环境 PATH、pnpm 入口及 Corepack 已缓存版本，未自动安装或重试。'
  if (/CommandNotFoundException|command not found/i.test(stderr))
    return '测试命令无法解析，请核对沙箱或 Conda 环境的 PATH 和工具安装情况。'
}

export async function runMeetingCheck(input: MeetingCheck, directory: string, environment: ProjectEnvironment | undefined,
  signal: AbortSignal, live: () => void, secrets: readonly string[]): Promise<{
    status: string; message?: string; exit_code?: number | null
    stdout?: { text: string; truncated: boolean }; stderr?: { text: string; truncated: boolean }
  }> {
  if (environment?.kind === 'docker') throw new Error('需要只读项目挂载')
  await verifyEnvironment(environment, directory, false, true, signal)
  live()
  const project = realpathSync(directory)
  if (!samePath(project, resolve(directory))) throw new Error('项目目录已变化')
  const base = resolve('.cache/meeting-checks')
  mkdirSync(base, { recursive: true })
  if (!samePath(realpathSync(base), base)) throw new Error('临时目录无效')
  const scratch = mkdtempSync(join(base, 'check-'))
  try {
    // The meeting already obtained a one-shot decision for this exact test.
    // Bind it to the translated command, without changing the scratch sandbox.
    const windows = process.platform === 'win32'
    const quoted = "'" + project.replaceAll("'", windows ? "''" : "'\\''") + "'"
    const shell = windows
      ? `$env:AGENTS_TEST_DIR = (Get-Location).Path\nSet-Location -LiteralPath ${quoted} -ErrorAction Stop\n`
      : `export AGENTS_TEST_DIR="$PWD"\ncd -- ${quoted} || exit 1\n`
    const script = shell + input.command + (windows ? '\nif (-not $?) { if ($LASTEXITCODE) { exit $LASTEXITCODE }; exit 1 }' : '')
    const command = environment?.kind === 'conda' ? condaShellCommand(environment, script) : script
    const tool = windows ? 'pwsh' : 'bash'
    const args = { description: input.description, command, timeoutMs: checkLimit }
    let consumed = false
    const tools = await AgentsTools.create({ directory: scratch, read_only: false, network_access: true,
      no_subagents: true, permission_mode: 'ask', event: () => {}, request: async (method, params) => {
        live()
        if (consumed || method !== 'item/commandExecution/requestApproval' || params.tool !== tool ||
            params.cwd !== scratch || params.escalation || !isDeepStrictEqual(params.arguments, args))
          throw new Error('会议测试与已批准命令不一致。')
        consumed = true
        return { decision: 'accept' }
      } },
    signal, value => redactValue(value, { secrets, maxLength: 65536 }))
    try {
      live()
      if (!samePath(realpathSync(directory), project)) throw new Error('项目目录已变化')
      const result = await tools.execute(randomUUID(), tool, args)
      live()
      const output = result.value as { exitCode?: number | null; timedOut?: boolean; aborted?: boolean
        stdout?: { text: string; truncated: boolean }; stderr?: { text: string; truncated: boolean }; sandbox?: { denied?: boolean } } | undefined
      if (result.isError || !output || output.sandbox?.denied) return { status: 'blocked', message: '沙箱不可用或操作超出隔离范围，未获得有效结果。' }
      const status = output.timedOut ? 'timeout' : output.aborted ? 'cancelled' : output.exitCode === 0 ? 'completed' : 'failed'
      const bounded = (stream?: { text: string; truncated: boolean }) => stream && ({
        text: stream.text.slice(0, 6000), truncated: stream.truncated || stream.text.length > 6000,
      })
      const message = status === 'failed' ? checkDiagnostic(output.stderr?.text ?? '') : undefined
      return { status, message, exit_code: output.exitCode ?? null, stdout: bounded(output.stdout), stderr: bounded(output.stderr) }
    } finally { await tools.close() }
  } finally {
    rmSync(scratch, { recursive: true, force: true, maxRetries: 2 })
  }
}
