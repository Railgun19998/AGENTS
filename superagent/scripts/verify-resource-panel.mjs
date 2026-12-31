/** Headless Edge smoke test. Only verified candidate bytes and in-memory API responses are served. */
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { readVerifiedBuild } from './build-manifest.ts'
import pkg from '../package.json' with { type: 'json' }

const build = resolve(process.env.CLUSTER_BUILD_DIR ?? '.cache/resource-inline-1229/candidate/app')
const files = readVerifiedBuild('.', build, pkg.version)
const { chromium } = await import(pathToFileURL(resolve(process.env.QA_PLAYWRIGHT ?? '.cache/visual-qa/node_modules/playwright/index.mjs')).href)
const dir = mkdtempSync(resolve('.cache/ui-resource-inline-'))
const browser = await chromium.launch({ executablePath: process.env.QA_EDGE ?? 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  headless: true, args: ['--disable-background-networking', '--disable-component-update'] })
const page = await browser.newPage({ viewport: { width: 1366, height: 900 }, serviceWorkers: 'block', reducedMotion: 'reduce' })
const origin = 'https://resources.invalid', errors = [], posts = [], queries = []
const since = Date.now() - 18_000, at = new Date(since).toISOString()
const conversation = { id: '7b2e3b82', owner: 'local-owner', title: '文件核验', created_at: at, updated_at: at, next_seq: 1 }
const message = { id: 'input', seq: 1, conversation_id: conversation.id, text: '核对文件内容。', attachment_ids: [], created_at: at, state: 'running' }
const data = {
  'agent-avatars': { items: {} },
  'agent-profiles/orchestrator/models': { models: [], default_model: '', status: 'available', detail: '' },
  'harness-settings': { version: 2, proxy: { mode: 'environment', url: '', no_proxy: '' }, lan_port: 4179, permission_mode: 'ask' },
  'app-update': { current_version: pkg.version, phase: 'idle', supported: true, config: { version: 1, mirror_url: '' } },
  conversations: { items: [conversation] },
  ['conversations/' + conversation.id]: { conversation, messages: [message], has_older: false },
  projects: [{ id: 'demo', name: '交付检查' }, { id: 'docs', name: '开发文档' }],
}
const file = { kind: 'file', name: 'src/modules/' + 'long-filename-'.repeat(7) + 'report.ts', mode: 'write' }
const rows = [
  { id: 'writer', project_id: 'demo', task_id: 'b127af42', agent: '执行员', state: 'active', since, resources: [file],
    reason: '按文件工具实际目标申请。', next_check: '工具终态及执行结束后复核' },
  { id: 'reader', conversation_id: conversation.id, agent: '总控', state: 'waiting', since, resources: [{ ...file, mode: 'stable' }],
    reason: '资源重叠，等待在先申请。', next_check: '资源释放、取消或复核时自动唤醒', blockers: ['writer'], can_cancel: true },
  { id: 'review', conversation_id: conversation.id, agent: '总控', state: 'review', since,
    resources: [{ kind: 'exclusive', name: 'device:tablet', mode: 'exclusive' }], can_review: true,
    reason: '旧执行尚未确认退出，保留原占用。', last_check: '尚未核实子进程退出。', next_check: '等待退出通知' },
]
const by = (role, name) => page.getByRole(role, { name, exact: true })
const button = name => by('button', name)
const shot = name => page.screenshot({ path: join(dir, name + '.png'), animations: 'disabled' })
page.setDefaultTimeout(8000)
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
        if (scope !== conversation.id) {
          errors.push('Unexpected resource scope ' + scope)
          return route.fulfill({ status: 403, json: { error: 'Unexpected resource scope' } })
        }
        return route.fulfill({ json: rows.filter(row => row.conversation_id === scope && row.state !== 'released') })
      }
      if (url.pathname.startsWith('/orchestrator/api/')) return route.fulfill({ json: data[path] ?? [] })
    }
    if (url.origin === origin && request.method() === 'POST' && request.headers()['idempotency-key'] && request.postData() === '{}') {
      posts.push(path)
      if (path === 'resource-occupancy/review/review') {
        Object.assign(rows.find(row => row.id === 'review'), { state: 'released', reason: '旧资源已释放。', can_review: false })
        return route.fulfill({ json: { reviewed: 'review' } })
      }
      if (path === 'resource-occupancy/reader/cancel') {
        rows.splice(rows.findIndex(row => row.id === 'reader'), 1)
        return route.fulfill({ json: { cancelled: 'reader' } })
      }
    }
    errors.push('Unexpected request ' + request.method() + ' ' + url.pathname)
    return route.abort()
  })
  await page.goto(origin)
  await button('打开对话：' + conversation.title).waitFor()
  assert.deepEqual(queries, [])
  await button('打开对话：' + conversation.title).click()
  const panel = page.locator('.fc-resource-wait')
  await panel.getByText(/已等待/).waitFor()
  await panel.getByText(file.name, { exact: true }).waitFor()
  await panel.getByText('device:tablet', { exact: true }).waitFor()
  assert.equal(await panel.getByText('执行员').count(), 0)
  assert.equal(await panel.locator('button').count(), 2)
  let layouts = 0
  for (const [width, height, colorScheme] of [[1366, 900, 'light'], [1280, 720, 'dark'], [390, 844, 'light'], [320, 680, 'dark']]) {
    await page.setViewportSize({ width, height })
    await page.emulateMedia({ colorScheme })
    await page.waitForFunction(value => document.documentElement.dataset.clusterTheme === value, colorScheme)
    assert.equal(await page.locator('[aria-label="资源占用"], .fc-resource-panel').count(), 0)
    assert.deepEqual(await page.locator('.fc-utility-grid button').allTextContents(), ['Agents', '已删除项目', '设置'])
    await panel.evaluate(el => { el.scrollTop = 0 })
    await shot('resources-' + width)
    const overflow = await panel.evaluate(el => [el, ...el.querySelectorAll('.fc-actions')].filter(item =>
      item.scrollWidth > item.clientWidth + 1).map(item => [item.className, item.scrollWidth, item.clientWidth]))
    assert.deepEqual(overflow, [], 'Horizontal overflow at ' + width + ' ' + JSON.stringify(overflow))
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1))
    layouts++
  }
  await button('取消我的等待').click()
  await button('取消我的等待').waitFor({ state: 'hidden' })
  assert.equal(await panel.locator('button').count(), 1)
  assert.equal(await panel.getByText(file.name, { exact: true }).count(), 0)
  await button('重新核查').click()
  await panel.waitFor({ state: 'detached' })
  assert.equal(rows.find(row => row.id === 'writer').state, 'active')
  assert.ok(queries.length >= 3 && queries.every(scope => scope === conversation.id))
  assert.deepEqual(posts, ['resource-occupancy/reader/cancel', 'resource-occupancy/review/review'])
  assert.deepEqual(errors, [])
  console.log(JSON.stringify({ layouts, queries, posts, version: pkg.version,
    inputs: JSON.parse(files.get('build-manifest.json').toString()).inputs_sha256, dir }))
} catch (error) {
  await shot('failure')
  console.error(dir, errors)
  throw error
} finally { await browser.close() }
