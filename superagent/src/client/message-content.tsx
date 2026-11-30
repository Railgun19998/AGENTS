/** One renderer for independent chats, legacy master replies and worker originals. */
import { MarkdownLite } from './widgets.tsx'
import { VisualBlockView, VisualResources } from './visuals.tsx'
import type { VisualBlock } from '../cluster/visual-model.ts'

export function MessageContent({ text, blocks, scopeId, className = '' }: { text: string; blocks?: VisualBlock[]; scopeId: string; className?: string }) {
  return <VisualResources blocks={blocks}>{!blocks?.length ? <MarkdownLite text={text} className={className} scopeId={scopeId} />
    : <div className={'dt-message-content ' + className}><MarkdownLite text={text} scopeId={scopeId} />
      {blocks.filter(block => !block.inline).map((block, index) => <div className="dt-visual" key={index}>{block.type === 'markdown' ? <MarkdownLite text={block.text} scopeId={scopeId} /> : <VisualBlockView block={block} scopeId={scopeId} />}</div>)}
    </div>}</VisualResources>
}
