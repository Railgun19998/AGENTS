/** Build from the current combined source tree, keeping content-addressed files used by open clients. */
import assert from 'node:assert/strict'
import { readFileSync, writeFileSync, mkdirSync, copyFileSync, existsSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { join, resolve } from 'node:path'
import { releaseTree, sealReleaseCandidate, verifyReleaseCandidate } from './release-candidate.mjs'

const phase = process.argv[3] ?? 'meeting-autonomy-1218'
assert.ok(['meeting-autonomy-1218', 'agy-permissions-1219', 'agy-resume-1219', 'meeting-members-1220', 'autonomy-1224', 'attachment-preview-1224'].includes(phase))
const base = resolve('.cache/input-output-upgrade', phase)
const app = resolve('.local-cluster/app'), candidate = join(base, 'app')
const inputs = () => ({ ...releaseTree('src'), config: readFileSync('tsdown.local.config.ts', 'utf8') })
const snapshot = join(base, 'sources.json')
if (process.argv[2] === 'check') {
  assert.deepEqual(inputs(), JSON.parse(readFileSync(snapshot, 'utf8')), 'Source changed after build')
  verifyReleaseCandidate(app, candidate)
  console.log('Verified live baseline, candidate and combined sources.')
} else {
  const source = inputs(), before = releaseTree(app)
  mkdirSync(base, { recursive: true })
  execFileSync(process.execPath, ['node_modules/tsdown/dist/run.mjs', '--config', 'tsdown.local.config.ts'],
    { env: { ...process.env, CLUSTER_BUILD_DIR: candidate }, stdio: 'inherit' })
  const preserved = []
  for (const file of Object.keys(before)) if (!existsSync(join(candidate, file))) {
    assert.match(file, /^[\w.-]+-[\w-]{8}\.js$/)
    copyFileSync(join(app, file), join(candidate, file))
    preserved.push(file)
  }
  const ui = readFileSync(join(candidate, 'local-ui.js'), 'utf8')
  const backend = readFileSync(join(candidate, 'local-host.js'), 'utf8')
  if (phase === 'attachment-preview-1224') {
    for (const name of ['fc-attachment-thumb', 'fc-attachment-images', 'fc-image-dialog', '关闭图片预览'])
      assert.ok(ui.includes(name), name)
    for (const name of ['attachments.added', 'GET attachments/:id/preview', 'reference_attachment_ids'])
      assert.ok(backend.includes(name), name)
  }
  if (phase === 'autonomy-1224') {
    for (const name of ['pending_objections', 'response_version', 'participation', 'planner_conclusion',
      'recovery_meeting_id', 'decision_protocol', 'resume_stalled', 'startup_retry_handled', 'execution.auto_resumed'])
      assert.ok(backend.includes(name), name)
  }
  if (phase === 'agy-permissions-1219' || phase === 'agy-resume-1219' || phase === 'meeting-members-1220') {
    for (const name of ['fc-room-check', 'decide_test']) assert.ok(ui.includes(name), name)
    for (const name of ['meeting_test', 'cluster-read-', 'cluster-chat-', 'AGY 权限配置未确认']) assert.ok(backend.includes(name), name)
    for (const name of ['cluster-text-guard', 'agents-single-chat', 'agents.agy.preflight']) assert.ok(!backend.includes(name), name)
  }
  if (phase === 'meeting-members-1220') {
    for (const name of ['fc-drawer-header', 'fc-drawer-member-btn', '成员列表', '查看成员用量：']) assert.ok(ui.includes(name), name)
  }
  for (const name of ['fc-room-entry', 'fc-conversation-delete', 'fc-invited-meeting-card', 'fc-consultation-records', 'participants', 'POST meetings', '历史草稿版本', '正在等待你的回复或决定'])
    assert.ok(ui.includes(name), name)
  for (const name of ['cluster_event_participants', 'forgetSources', 'DELETE conversations/:id', 'request_team', 'consult_agents', 'wait_consultations', 'invite_planner', 'meeting_conflict', 'MEETING_PROTOCOL_INSTRUCTIONS', 'draft_history', 'confirmed_draft'])
    assert.ok(backend.includes(name), name)
  assert.deepEqual(inputs(), source, 'Source changed during build')
  writeFileSync(snapshot, JSON.stringify(source))
  const release = sealReleaseCandidate(app, candidate, before)
  console.log({ preserved, files: Object.keys(release.candidate).length, changed: Object.keys(release.candidate).filter(f => release.candidate[f] !== before[f]) })
}
