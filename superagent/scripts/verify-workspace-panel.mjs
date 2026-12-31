/** W46. Real candidate UI with a synthetic owner and separately scoped peer.
 * All assets and responses stay in memory. No server, task or model is started. */
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { readVerifiedBuild } from './build-manifest.ts'
import pkg from '../package.json' with { type: 'json' }

assert.match(realpathSync.native('.').replaceAll('\\', '/'), /\/\.cache\/(?:resource-suite|wi)-[^/]+\/AGENTS\/superagent$/i)
const files = readVerifiedBuild('.', resolve(process.env.CLUSTER_BUILD_DIR), pkg.version)
const { chromium } = await import(pathToFileURL(resolve(process.env.QA_PLAYWRIGHT)).href)
mkdirSync('.cache', { recursive: true })
const dir = mkdtempSync(resolve('.cache/ui-workspace-'))
const browser = await chromium.launch({ executablePath: process.env.QA_EDGE ?? 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  headless: true, args: ['--disable-background-networking', '--disable-component-update'] })
const origin = 'https://resources.invalid', history = []
const sizes = [[1366, 900, 'light'], [1280, 720, 'dark'], [390, 844, 'light'], [320, 680, 'dark']]
const feedback = '上传保留五秒，查询使用十秒。'

async function exercise(user, view) {
  const owner = user === 'owner', ordinary = view === 'ordinary', label = user + '-' + view
  const page = await browser.newPage({ viewport: { width: 1366, height: 900 }, serviceWorkers: 'block', reducedMotion: 'reduce' })
  page.setDefaultTimeout(8000)
  const errors = [], posts = [], queries = [], layouts = []
  const since = Date.now() - 18000, at = new Date(since).toISOString()
  const id = owner ? 'b127af42' : '876178d2'
  const task = { id, project_id: 'demo', owner: user, version: 7, title: '修复并核对超时设置',
    stage: 'waiting_input', goal: '保存已有行为并核对差异。', mode: 'plan', ticket_ids: [], created_at: at, updated_at: at }
  const conversation = { id: '7b2e3b82', owner: user, ...(!ordinary && { task_id: id }), title: '文件核验', created_at: at, updated_at: at, next_seq: 1 }
  const scopeId = ordinary ? conversation.id : id
  const ownership = ordinary ? { conversation_id: conversation.id } : { task_id: id }
  const message = { id: 'input', seq: 1, conversation_id: conversation.id, text: task.goal, attachment_ids: [], created_at: at, state: 'running' }
  const file = { kind: 'file', name: 'src/modules/' + 'long-filename-'.repeat(7) + 'report.ts', mode: 'write' }
  const integration = { state: 'conflict', basis: 'a'.repeat(64), can_decide: true, count: 2, conflicts: [
    { path: 'src/private/config.ts', reason: '同一位置有不同修改' }, { path: file.name, reason: '删除和编辑冲突' }] }
  const detail = { task, work_items: [], native_requests: [], approvals: [], last_seq: 0, events: [], attachments: [],
    ...(owner && { integration }) }
  const data = {
    'agent-avatars': { items: {} },
    'agent-profiles/orchestrator/models': { models: [], default_model: '', status: 'available', detail: '' },
    'harness-settings': { version: 2, proxy: { mode: 'environment', url: '', no_proxy: '' }, lan_port: 4179, permission_mode: 'ask' },
    'app-update': { current_version: pkg.version, phase: 'idle', supported: true, config: { version: 1, mirror_url: '' } },
    conversations: { items: [conversation] },
    ['conversations/' + conversation.id]: { conversation, messages: [message], has_older: false },
    projects: [{ id: 'demo', name: '交付检查' }],
    'projects/demo/memory': { files: [], jobs: [], limits: { summary: 1024, handbook: 4096 } },
    'task-groups': { items: ordinary ? [] : [task] },
    ['task-groups/' + id]: detail,
    ['task-groups/' + id + '/activity']: { events: [], entries: [], next_entry: 0, next_event: 0, has_older: false, has_more: false },
    ['task-groups/' + id + '/memory']: { entries: [], jobs: [], summaries: [] },
    ['task-groups/' + id + '/messages']: { items: [] },
    ['task-groups/' + id + '/steering']: { targets: [], receipts: [] },
  }
  const rows = [
    { id: 'writer', task_id: 'different', agent: '外部占用者', state: 'active', since, resources: [file] },
    { id: user + '-reader', ...ownership, agent: '总控', state: 'waiting', since, resources: [{ ...file, mode: 'stable' }],
      reason: '资源重叠，等待在先申请。', next_check: '资源释放、取消或复核时自动唤醒',
      blocker_labels: [owner ? '任务 12345678 · 核对配置' : '其他受保护的任务'], can_cancel: true },
    { id: 'review', ...ownership, agent: '总控', state: 'review', since,
      resources: [{ kind: 'exclusive', name: 'device:tablet', mode: 'exclusive' }], can_review: owner,
      reason: '旧执行尚未确认退出，保留原占用。', last_check: '尚未核实子进程退出。', next_check: '等待退出通知' },
  ]
  const button = name => page.getByRole('button', { name, exact: true })
  const shot = name => page.screenshot({ path: join(dir, label + '-' + name + '.png'), animations: 'disabled' })
  page.on('pageerror', error => errors.push(error.stack ?? String(error)))
  try {
    await page.route('**/*', route => {
      const request = route.request(), url = new URL(request.url())
      const path = url.pathname.slice('/orchestrator/api/'.length)
      if (url.origin === origin && request.method() === 'GET') {
        if (url.pathname === '/') return route.fulfill({ contentType: 'text/html', body:
          '<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
          '<body><div id="root"></div><script type="module" src="/local-ui.js"></script></body></html>' })
        const asset = files.get(url.pathname.slice(1))
        if (asset) return route.fulfill({ contentType: 'text/javascript', body: asset })
        if (path === 'resource-occupancy') {
          const scope = url.searchParams.get('scope_id')
          queries.push(scope)
          if (scope !== scopeId) errors.push('Unexpected resource scope ' + scope)
          return route.fulfill({ json: rows.filter(row => (row.task_id ?? row.conversation_id) === scope && row.state !== 'released') })
        }
        if (url.pathname.startsWith('/orchestrator/api/')) return route.fulfill({ json: data[path] ?? [] })
      }
      if (url.origin === origin && request.method() === 'POST' && request.headers()['idempotency-key']) {
        const body = request.postDataJSON()
        posts.push({ path, body })
        if (path === 'resource-occupancy/review/review' && owner) {
          rows[2].state = 'released'
          return route.fulfill({ json: { reviewed: 'review' } })
        }
        if (path === 'resource-occupancy/' + user + '-reader/cancel') {
          rows[1].state = 'released'
          return route.fulfill({ json: { cancelled: rows[1].id } })
        }
        if (path === 'task-groups/' + id + '/plan-requests' && owner && body.workspace_choice === integration.basis) {
          integration.can_decide = false
          task.planning = { id: 'revision', state: 'queued', kind: 'plan' }
          return route.fulfill({ json: detail })
        }
      }
      errors.push('Unexpected request ' + request.method() + ' ' + url.pathname)
      return route.abort()
    })
    await page.goto(origin)
    await button('打开对话：' + conversation.title).waitFor()
    assert.deepEqual(queries, [])
    if (view !== 'task') await button('打开对话：' + conversation.title).click()
    else {
      await page.locator('summary[aria-label="交付检查工作空间"]').click()
      await button('交付检查 · 任务中心').click()
      await page.locator('.fc-task-open').click()
    }
    const panel = page.locator('.fc-resource-wait')
    await panel.getByText(/已等待/).waitFor()
    await panel.getByText(file.name, { exact: true }).waitFor()
    await panel.getByText(owner ? /核对配置/ : /其他受保护的任务/).waitFor()
    if (owner && !ordinary) await button('核对冲突').waitFor()
    if (ordinary) assert.equal(await button('核对冲突').count(), 0)
    if (!owner) assert.doesNotMatch(await page.locator('body').innerText(), /12345678|核对配置|private|核对冲突|重新核查|外部占用者/)
    assert.equal(await panel.locator('button').count(), owner ? 2 : 1)
    for (const [width, height, colorScheme] of sizes) {
      await page.setViewportSize({ width, height })
      await page.emulateMedia({ colorScheme })
      await page.waitForFunction(value => document.documentElement.dataset.clusterTheme === value, colorScheme)
      assert.equal(await page.locator('[aria-label="资源占用"], .fc-resource-panel').count(), 0)
      assert.deepEqual(await page.locator('.fc-utility-grid button').allTextContents(), ['Agents', '已删除项目', '设置'])
      await panel.evaluate(el => { el.scrollTop = 0 })
      await panel.scrollIntoViewIfNeeded()
      await shot(String(width))
      const overflow = await page.locator('.fc-resource-wait, .fc-workspace-notice').evaluateAll(els =>
        els.flatMap(el => [el, ...el.querySelectorAll('.fc-actions')]).filter(el => el.scrollWidth > el.clientWidth + 1 || !el.clientHeight)
          .map(el => [el.className, el.scrollWidth, el.clientWidth, el.clientHeight]))
      assert.deepEqual(overflow, [], 'Overflow at ' + width + ' ' + JSON.stringify(overflow))
      assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1))
      layouts.push({ width, height, colorScheme })
    }
    await button('取消我的等待').click()
    await button('取消我的等待').waitFor({ state: 'hidden' })
    const expected = [{ path: 'resource-occupancy/' + user + '-reader/cancel', body: {} }]
    if (owner) {
      await button('重新核查').click()
      await panel.waitFor({ state: 'detached' })
      expected.push({ path: 'resource-occupancy/review/review', body: {} })
    } else assert.equal(rows[2].state, 'review')
    if (owner && !ordinary) {
      const submit = button('交给总控修订')
      await button('核对冲突').click()
      await page.getByLabel('冲突处理意见').fill(feedback)
      await shot('review')
      integration.basis = 'b'.repeat(64)
      await page.getByText(/候选、任务版本或授权已变化/).waitFor()
      assert(await submit.isDisabled())
      assert.deepEqual(posts, expected)
      await button('返回').click()
      await button('核对冲突').click()
      await page.getByLabel('冲突处理意见').fill(feedback)
      await submit.click()
      await page.getByText(/正在处理修订/).waitFor()
      expected.push({ path: 'task-groups/' + id + '/plan-requests', body: {
        expected_version: 7, workspace_choice: integration.basis, feedback } })
    }
    assert.equal(rows[0].state, 'active')
    assert.ok(queries.length >= 2 && queries.every(scope => scope === scopeId))
    assert.deepEqual(posts, expected)
    assert.deepEqual(errors, [])
    history.push({ user, view, queries, posts, layouts })
  } catch (error) {
    await shot('failure')
    console.error(dir, label, errors, queries, posts, (await page.locator('body').innerText()).slice(0, 800))
    throw error
  } finally { await page.close() }
}
try {
  for (const user of ['owner', 'peer']) for (const view of ['task', 'chat', 'ordinary']) await exercise(user, view)
  const summary = { dir, browser: browser.version(), version: pkg.version, history,
    inputs: JSON.parse(files.get('build-manifest.json').toString()).inputs_sha256 }
  writeFileSync(join(dir, 'results.json'), JSON.stringify(summary, null, 2))
  console.log(JSON.stringify(summary))
} finally { await browser.close() }
