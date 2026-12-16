/** Independent artifact checks: inspect and exercise compiled helpers without starting the host or a real runtime. */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { resolve, join } from 'node:path'
import ts from 'typescript'
import { releaseTree, verifyReleaseCandidate } from './release-candidate.mjs'
const directory = resolve(process.argv[2] ?? '.cache/candidates/native-context-envelope-2026-12-10'), candidate = join(directory, 'app')
assert.ok(existsSync(candidate), 'Candidate app is missing')
const checks = [], compiled = Object.keys(releaseTree(candidate)).filter(name => name.endsWith('.js') && !name.startsWith('visual-') && name !== 'local-ui.js')
  .map(name => readFileSync(join(candidate, name), 'utf8')).join('\n')
for (const name of Object.keys(releaseTree(candidate)).filter(name => name.endsWith('.js'))) {
  const result = spawnSync(process.execPath, ['--check', join(candidate, name)], { encoding: 'utf8', windowsHide: true })
  assert.equal(result.status, 0, name + ': ' + result.stderr); checks.push({ syntax: name, exit_code: result.status })
}
for (const text of ['agents-host-envelope-v1', 'native_context_delta', 'saved_fragment_only', 'AGY 规则租约', 'delivered_attachments']) assert.ok(compiled.includes(text), 'Compiled behavior missing: ' + text)
const ast = ts.createSourceFile('local-host.js', compiled, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS), functions = new Map(), declarations = []
for (const node of ast.statements) {
  if (ts.isFunctionDeclaration(node) && node.name) functions.set(node.name.text, node.getText(ast))
  if (ts.isVariableStatement(node)) for (const declaration of node.declarationList.declarations) declarations.push(declaration)
}
const rule = [...functions].find(([name]) => name === 'ruleDirectoryOperation')?.[1]
assert.ok(rule, 'Compiled self-contained rule-cache operation missing')
assert.ok(!/__vite|__require|import_node/.test(rule), 'Container operation unexpectedly depends on a host/bundler closure')
const marker = declarations.find(node => node.initializer && ts.isCallExpression(node.initializer) && node.initializer.expression.getText(ast) === 'Symbol'
  && node.initializer.arguments[0]?.getText(ast).includes('agents-host-envelope-v1'))
assert.ok(marker, 'Compiled host envelope identity missing')
const selected = ['isHostEnvelope', 'markHostEnvelope', 'embed', 'extendHostEnvelope'].map(name => { assert.ok(functions.has(name), 'Compiled envelope helper missing: ' + name); return functions.get(name) })
const fixture = join(directory, 'fixtures', 'compiled-check.mjs'), root = join(directory, 'fixtures', 'compiled-rules')
mkdirSync(join(directory, 'fixtures'), { recursive: true })
writeFileSync(fixture, `import assert from 'node:assert/strict'; import {z} from 'zod';\nconst ${marker.getText(ast)};\n${selected.join('\n')}\n${rule}\n
const schema={type:'object',additionalProperties:false,$defs:{Same:{type:'string',minLength:2}},properties:{response:{$ref:'#/$defs/Same'},value:{type:'number'}},required:['response','value']};
const e=extendHostEnvelope(schema,[]),value={response:'business',value:0};assert.deepEqual(e.finish({response:value}),value);assert.ok(isHostEnvelope({...e.schema}));
assert.ok(z.fromJSONSchema(e.schema).safeParse({response:value}).success);assert.ok(!z.fromJSONSchema(e.schema).safeParse({response:{...value,extra:true}}).success);
const root=${JSON.stringify(root)}, files={'.agents/agents/compiled.md':'immutable compiled rule'};
const first=await ruleDirectoryOperation({operation:'acquire',root,identity:'compiled-scope',files});const second=await ruleDirectoryOperation({operation:'acquire',root,identity:'compiled-scope',files});assert.equal(first.directory,second.directory);assert.notEqual(first.token,second.token);
await ruleDirectoryOperation({operation:'release',root,key:first.key,token:first.token});await ruleDirectoryOperation({operation:'collect',root,keep:0});
await ruleDirectoryOperation({operation:'release',root,key:second.key,token:second.token});const collected=await ruleDirectoryOperation({operation:'collect',root,keep:0});assert.equal(collected.removed.length,1);
process.stdout.write(JSON.stringify({compiled_envelope:true,compiled_rule_lifecycle:true}));\n`)
const exercised = spawnSync(process.execPath, [fixture], { encoding: 'utf8', windowsHide: true })
assert.equal(exercised.status, 0, exercised.stderr)
checks.push(JSON.parse(exercised.stdout))
const source = resolve('.local-cluster/app')
const manifest = existsSync(join(directory, 'release.json')) ? verifyReleaseCandidate(source, candidate) : undefined
const result = { version: 1, source: source, candidate, checks, source_binding: !!manifest, candidate_files: Object.keys(releaseTree(candidate)).length,
  actual_host_started: false, real_models: false, real_accounts: false, docker_executed: false, passed: true }
writeFileSync(join(directory, 'compiled-check.json'), JSON.stringify(result, null, 2)); process.stdout.write(JSON.stringify({ candidate, syntax_checks: checks.length - 1, compiled_helpers: checks.at(-1), source_binding: !!manifest, passed: true }) + '\n')
