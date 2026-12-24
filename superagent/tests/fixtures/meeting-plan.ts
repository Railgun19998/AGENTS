import { expect, vi } from 'vitest'
import type { clusterHost } from './cluster.ts'
import type { MeetingView } from '../../src/cluster/meetings.ts'

export const fixtureDirectory = 'C:\\Projects\\SyntheticMeeting'
export const planFor = (goal: string) => ({
  title: '正式执行', goal, constraints: ['保留原始数据'], approach: '先核对接口约定，再检查成本', deliverables: ['独立核对记录'],
  steps: [{ id: 'one', role: 'analyst', agent_id: 'analyst', title: '核对成本', acceptance: '保留核对证据', depends_on: [],
    references: [], input_files: [], output_files: [], write_paths: [], reuse_artifact_ids: [] }],
  execution: { runtime: 'agent_profiles', working_directory: fixtureDirectory, tools: ['native-read-only'],
    network_access: false, external_data: '无', max_workers: 1 },
})
export async function reviewPlan(host: ReturnType<typeof clusterHost>, room: MeetingView, speaker = room.draft_author) {
  const path = 'meetings/' + room.id, headers = { 'idempotency-key': crypto.randomUUID() }
  const review = await host.request('POST', path, { action: 'finalize', expected_version: room.version, speaker }, headers)
  expect(review.status, JSON.stringify(review.body.error)).toBe(200)
  const get = () => host.orchestrator.meetings.get(room.id, room.owner)
  await vi.waitFor(() => expect(get().state, get().error).toBe('ready'), { timeout: 3000 })
  const { version, candidate, error, task_version } = get()
  expect(candidate, error).toBeDefined()
  return { action: 'confirm', expected_version: version, task_version,
    candidate_id: candidate!.id, target_hash: candidate!.plan.hash, execution_hash: candidate!.envelope.hash }
}
