/** Only attest positions of Python header keys. Never evaluate the file, resolve
 * its imports or substitute a value into the original bytes being inspected. */
import type { SyntaxNode } from '@lezer/common'
import { parser } from '@lezer/python'

const python = parser.configure({ strict: true })
const envCall = /^os\.(?:getenv|environ\.get)\(\s*(["'])[A-Za-z_][A-Za-z_0-9]*\1\s*,\s*(["'])\2\s*\)(?:\.strip\(\))?$/
const directBody = (n: SyntaxNode | null) => n?.name === 'Script' || n?.name === 'Body' && n.parent?.name === 'FunctionDefinition'

function scope(node: SyntaxNode): SyntaxNode | undefined {
  for (let p = node.parent; p; p = p.parent) {
    if (p.name === 'Script' || p.name === 'FunctionDefinition') return p
    if (['ClassDefinition', 'LambdaExpression', 'FormatString'].includes(p.name) || p.name.endsWith('ComprehensionExpression')) return
  }
}
function inScope(n: SyntaxNode, owner: SyntaxNode) {
  const enclosing = scope(n)
  return enclosing?.from === owner.from && enclosing.name === owner.name
}

// Strict Lezer parsing still accepts context-free statements such as a
// module-level return. Fail closed for these and for ambiguous control flow.
function legalControl(node: SyntaxNode): boolean {
  const loop = node.name === 'ContinueStatement' || node.name === 'BreakStatement'
  for (let p = node.parent; p; p = p.parent) {
    if (loop && (p.name === 'ForStatement' || p.name === 'WhileStatement') && node.from < (p.getChild('else')?.from ?? p.to)) return true
    if (p.name === 'ClassDefinition') return false
    if (p.name === 'FunctionDefinition') return !loop && (node.name !== 'AwaitExpression' || !!p.getChild('async'))
  }
  return false
}

// A target can be inside a tuple, a subscript, an alias, a pattern or a
// parameter list. Unknown shadowing must never turn into a second safe source.
function binding(node: SyntaxNode): boolean {
  for (let p = node.parent; p; p = p.parent) {
    if (p.name.endsWith('ComprehensionExpression') && p.getChildren('in').some(input => node.to < input.from)) return true
    switch (p.name) {
      case 'Body': case 'Script': return false
      case 'ParamList': case 'CapturePattern': case 'AsPattern': case 'ScopeStatement':
      case 'DeleteStatement': case 'ImportStatement': case 'TypeDefinition': return true
      case 'FunctionDefinition': case 'ClassDefinition': return p.getChild('VariableName')?.from === node.from
      case 'ForStatement': return node.from < (p.getChild('in')?.from ?? p.to)
      case 'WithStatement': case 'TryStatement': return !!p.getChild('as')
      case 'NamedExpression': case 'AssignStatement': case 'UpdateStatement':
        return p.getChildren('AssignOp').some(op => node.to <= op.from) ||
          node.to <= (p.getChild('UpdateOp')?.from ?? -1) || node.to <= (p.getChild('TypeDef')?.from ?? -1)
    }
  }
  return false
}

export function pythonBearerOffsets(text: string): Set<number> | undefined {
  // Bound the optional exception, never the mandatory scan of the entire file.
  if (text.length > 1024 * 1024 || !text.includes('Bearer ') || !text.includes('os.')) return
  try {
    const tree = python.parse(text)
    const raw = (n: SyntaxNode) => text.slice(n.from, n.to)
    const writes = new Map<string, SyntaxNode[]>(), headers: SyntaxNode[] = [], imports: SyntaxNode[] = []
    const indent = new Map<number, string>()
    let safe = true
    tree.iterate({ enter(ref) {
      if (!safe) return false
      const n = ref.node, parent = n.parent
      if (ref.type.isError) { safe = false; return false }
      if (/^(?:ReturnStatement|YieldStatement|AwaitExpression|ContinueStatement|BreakStatement)$/.test(n.name) &&
          !legalControl(n)) safe = false
      // The editor grammar tolerates extra indentation. Require consistent
      // columns on real statements, not on comments or continued expressions.
      if ((parent?.name === 'Body' || parent?.name === 'Script') && n.name !== ':' && n.name !== 'Comment') {
        const prefix = text.slice(text.lastIndexOf('\n', n.from - 1) + 1, n.from)
        if (/^[ \t]*$/.test(prefix)) {
          if (parent.name === 'Script' ? !!prefix : !prefix || (indent.get(parent.from) ?? prefix) !== prefix) safe = false
          indent.set(parent.from, prefix)
        }
      }
      if (n.name === 'ImportStatement' && n.getChild('*')) safe = false
      if (n.name === 'CallExpression' && n.firstChild) {
        const target = raw(n.firstChild).replace(/\s+/g, '')
        if (/^(?:exec|eval|globals|locals|vars|setattr|delattr|os\.(?:putenv|unsetenv|environ\.(?:update|clear|setdefault|pop|__setitem__)))$/.test(target)) safe = false
      }
      if (n.name === 'String' && parent?.name === 'DictionaryExpression' && n.nextSibling?.name === ':' &&
          /^(["'])Authorization\1$/i.test(raw(n))) headers.push(n)
      if (n.name !== 'VariableName' || !parent || !binding(n)) return
      const id = raw(n).normalize('NFKC')
      if (id === 'os') {
        if (parent.name === 'ImportStatement' && /^import\s+(?:\w+\s*,\s*)*os(?:\s*,\s*\w+)*$/.test(raw(parent)) && directBody(parent.parent)) imports.push(parent)
        else safe = false
      }
      const found = writes.get(id) ?? []
      found.push(n)
      writes.set(id, found)
    } })
    if (!safe || !imports.length || headers.length > 256) return
    const allowed = new Set<number>()
    for (const key of headers) {
      const expr = key.nextSibling!.nextSibling, prefix = expr?.firstChild, op = prefix?.nextSibling, variable = op?.nextSibling
      if (expr?.name !== 'BinaryExpression' || prefix?.name !== 'String' || !/^(["'])Bearer \1$/.test(raw(prefix)) ||
          op?.name !== 'ArithOp' || raw(op) !== '+' || variable?.name !== 'VariableName' || variable.nextSibling) continue
      const id = raw(variable), owner = scope(expr)
      if (!owner || !/^[a-zA-Z_]\w*$/.test(id)) continue
      const targets = writes.get(id)?.filter(n => {
        // Sibling functions have independent locals. Any enclosing,
        // nested or unrecognized scope can still indicate shadowing.
        const other = scope(/^(?:Function|Class)Definition$/.test(n.parent!.name) ? n.parent! : n)
        return !other || (owner.from < other.to && other.from < owner.to)
      })
      const target = targets?.[0]
      if (!target || targets?.length !== 1 || raw(target) !== id) continue
      const source = target.parent!, value = source.lastChild
      if (source.name !== 'AssignStatement' || source.to >= key.from || !directBody(source.parent) ||
          !inScope(source, owner) || source.firstChild?.from !== target.from ||
          source.firstChild?.nextSibling?.name !== 'AssignOp' || value?.name !== 'CallExpression' ||
          value.prevSibling?.from !== source.firstChild.nextSibling.from || !envCall.test(raw(value))) continue
      if (imports.some(imp => imp.to < source.from && (imp.parent?.name === 'Script' || inScope(imp, owner))))
        allowed.add(key.from + 1)
    }
    return allowed
  } catch { return }
}
