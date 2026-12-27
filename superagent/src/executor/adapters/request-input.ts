/** Prompt-only interaction shared by API tools and Codex isolated dynamic tools. */
import { z } from 'zod'
import { UserQuestionsSchema, type AskUser } from './user-questions.ts'

export const inputArguments = z.object({ questions: z.array(z.object({
  id: z.string().min(1).max(80), question: z.string().min(1).max(2000),
  options: z.array(z.object({ label: z.string().min(1).max(200), description: z.string().max(1000).optional() }).strict()).max(6).optional(),
  multi_select: z.boolean().optional(),
}).strict()).min(1).max(3) }).strict()
const { $schema, ...parameters } = z.toJSONSchema(inputArguments)
export const requestInputTool = {
  name: 'request_user_input', description: 'Ask for missing information or a choice. An answer does not change tool permissions.',
  parameters: { ...parameters, type: 'object' as const },
}

export async function requestInput(ask: AskUser, args: unknown, signal: AbortSignal) {
  const questions = UserQuestionsSchema.parse(inputArguments.parse(args).questions)
  return waitForAnswer(signal, () => ask(questions))
}

/** Host question lifetimes can exceed a native call. Release the tool on cancellation or transport loss. */
export async function waitForAnswer<T>(signal: AbortSignal, ask: () => Promise<T>): Promise<T> {
  signal.throwIfAborted()
  let cancel!: () => void
  const cancelled = new Promise<never>((_, reject) => {
    cancel = () => reject(new Error('本次提问已取消。'))
    signal.addEventListener('abort', cancel, { once: true })
  })
  try { return await Promise.race([ask(), cancelled]) }
  finally { signal.removeEventListener('abort', cancel) }
}
