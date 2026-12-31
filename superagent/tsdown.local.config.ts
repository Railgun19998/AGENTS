import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { defineConfig, type RolldownChunk } from 'tsdown'
import { inputDigest, writeBuildManifest } from './scripts/build-manifest.ts'
const raw = { name: 'raw', resolveId: (source: string, importer?: string) => source.endsWith('?raw') && importer ? resolve(dirname(importer), source) : undefined,
  load: (id: string) => id.endsWith('?raw') ? { code: `export default ${JSON.stringify(readFileSync(id.slice(0, -4), 'utf8'))}`, moduleType: 'js' as const } : undefined }
const outDir = process.env.CLUSTER_BUILD_DIR ?? '.local-cluster/app'
const version = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')).version
if (typeof version !== 'string' || !/^\d+\.\d+\.\d+$/.test(version)) throw new Error('Invalid AGENTS package version')
const root = dirname(fileURLToPath(import.meta.url))
const inputs = inputDigest(root)
const targets = new Map<string, RolldownChunk[]>()
const hooks = (target: string) => ({
  'build:done'({ chunks }: { chunks: RolldownChunk[] }) {
    targets.set(target, [...chunks])
    if (targets.size !== 2) return
    if (inputDigest(root) !== inputs) throw new Error('Build inputs changed during compilation. Rebuild before packaging.')
    const files = new Map<string, string | Uint8Array>()
    for (const output of targets.values()) for (const chunk of output) {
      if (files.has(chunk.fileName)) throw new Error(`Duplicate build output: ${chunk.fileName}`)
      files.set(chunk.fileName, chunk.type === 'chunk' ? chunk.code : chunk.source)
    }
    if (!files.has('resource-observer.js')) throw new Error('Missing process observer for resource recovery.')
    writeBuildManifest(outDir, version, inputs, files)
  },
})
const banner = (chunk: { name: string }) => ['local-host', 'local-ui'].includes(chunk.name) ? `/* AGENTS build ${version} */` : ''
export default defineConfig([
  { entry: { 'local-host': 'src/app/local-host.ts', 'dsh-worker': 'src/executor/adapters/dsh-worker.ts', 'pdf-worker': 'src/cluster/pdf-worker.ts', 'document-worker': 'src/cluster/document-worker.ts', 'resource-observer': 'src/executor/resource-observer.ts' }, outDir, format: 'esm', fixedExtension: false, platform: 'node', target: 'es2024', dts: false, clean: true,
    hooks: hooks('host'), define: { __AGENTS_BUILD_VERSION__: JSON.stringify(version) }, outputOptions: { banner },
    deps: { alwaysBundle: [/^@lezer\//], neverBundle: [/^@deepseek-ai\//, 'zod', 'koffi', 'proper-lockfile', 'pdfjs-dist', '@napi-rs/canvas', 'node-pty', 'exceljs', 'mammoth'] } },
  { entry: { 'local-ui': 'src/client/local.tsx' }, outDir, format: 'esm', platform: 'browser', target: 'es2022', dts: false, clean: false,
    hooks: hooks('ui'), outputOptions: { banner, chunkFileNames: 'visual-[name]-[hash].js' },
    plugins: [raw], deps: { alwaysBundle: [/./] }, env: { NODE_ENV: 'production' } },
])
