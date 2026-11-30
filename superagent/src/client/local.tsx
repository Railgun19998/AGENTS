/** Development entry for the SAME cluster components used by the DSH plugin panel. */
import { createRoot } from 'react-dom/client'
import { PanelProvider } from './provider.tsx'
import { zh } from './locales.ts'
import type { T } from './text.ts'
import { ProjectWorkbench } from './project-workbench.tsx'

const t = ((key: keyof typeof zh, values?: Record<string, string>) => (zh[key] ?? key).replace(/\{(\w+)\}/g, (match, name: string) => values?.[name] ?? match)) as T
function LocalApp() {
  return <PanelProvider t={t} loadState={false}><ProjectWorkbench /></PanelProvider>
}
createRoot(document.getElementById('root')!).render(<LocalApp />)
