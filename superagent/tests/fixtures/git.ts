/** The environment of the git processes the tests start. */
import { GIT_LOCATION } from '../../src/infra/environment.ts'
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, lstatSync, realpathSync } from 'node:fs'
import { basename, dirname, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import assert from 'node:assert/strict'

export const gitFixtureRoot = () => process.env.AGENTS_GIT_FIXTURE_ROOT || tmpdir()

/** Guard legacy fixture writes too. An init may create only a known child of this new test area. */
export function checkFixtureRoot(area: string, name: 'repo'|'widgets'|'scratch', init=false) {
  assert.equal(realpathSync(dirname(area)),realpathSync(gitFixtureRoot()))
  assert.match(basename(area),/^(environment|deployment)-[a-zA-Z0-9]{6}$/)
  assert.ok(lstatSync(area).isDirectory())
  const root=resolve(area,name), env=gitEnv({GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:process.platform==='win32'?'NUL':'/dev/null',LC_ALL:'C'})
  if (init) {
    const cwd=existsSync(root)?root:area
    assert.ok(lstatSync(cwd).isDirectory())
    const result=spawnSync('git',['rev-parse','--show-toplevel'],{cwd,env,encoding:'utf8',windowsHide:true})
    assert.equal(result.status,128)
    assert.match(result.stderr,/not a git repository/)
  } else {
    const top=execFileSync('git',['rev-parse','--show-toplevel'],{cwd:root,env,encoding:'utf8',windowsHide:true}).trim()
    assert.equal(realpathSync(top),realpathSync(root))
  }
}

/**
 * The process environment with `extra`, and without the variables that tell git which repository to act on (`GIT_LOCATION`):
 * the tests run inside `git rebase --exec` inherit GIT_DIR, and a `git init` there would reinitialize the repository under test.
 */
export const gitEnv = (extra: Record<string, string> = {}): Record<string, string | undefined> =>
  ({ ...process.env, ...Object.fromEntries(GIT_LOCATION.map(name => [name, undefined])), ...extra })
