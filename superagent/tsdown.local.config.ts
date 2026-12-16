import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { defineConfig } from 'tsdown'
const raw = { name: 'raw', resolveId: (source: string, importer?: string) => source.endsWith('?raw') && importer ? resolve(dirname(importer), source) : undefined,
  load: (id: string) => id.endsWith('?raw') ? { code: `export default ${JSON.stringify(readFileSync(id.slice(0, -4), 'utf8'))}`, moduleType: 'js' as const } : undefined }
const outDir = process.env.CLUSTER_BUILD_DIR ?? '.local-cluster/app'
export default defineConfig([
  { entry: { 'local-host': 'src/app/local-host.ts', 'dsh-worker': 'src/executor/adapters/dsh-worker.ts', 'pdf-worker': 'src/cluster/pdf-worker.ts', 'document-worker': 'src/cluster/document-worker.ts' }, outDir, format: 'esm', fixedExtension: false, platform: 'node', target: 'es2024', dts: false, clean: true,
    deps: { neverBundle: [/^@deepseek-ai\//, 'zod', 'koffi', 'proper-lockfile', 'pdfjs-dist', '@napi-rs/canvas', 'node-pty', 'exceljs', 'mammoth'] } },
  { entry: { 'local-ui': 'src/client/local.tsx' }, outDir, format: 'esm', platform: 'browser', target: 'es2022', dts: false, clean: false,
    outputOptions: { chunkFileNames: 'visual-[name]-[hash].js' },
    plugins: [raw], deps: { alwaysBundle: [/./] }, env: { NODE_ENV: 'production' } },
])
