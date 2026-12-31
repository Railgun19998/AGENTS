/** Shared by business validation, model schemas and the local structured-output reader. */
export const resourceKey = /^((db|device):[\p{L}\p{N}_.-]+|port:([1-9][0-9]{0,3}|[1-5][0-9]{4}|6[0-4][0-9]{3}|65[0-4][0-9]{2}|655[0-2][0-9]|6553[0-5]))$/u

// Only the host constructs these names from physical repository identities.
// Never use this expression for public request validation.
const gitKey = /^git:([0-9a-f]{64}):(admin|maintenance|(?:private|ref)-[0-9a-f]{64})$/
export function exclusiveConflict(left: string[], right: string[]) {
  return left.some(a => {
    if (right.includes(a)) return true
    const first = gitKey.exec(a)
    return !!first && right.some(b => {
      const second = gitKey.exec(b)
      return first[1] === second?.[1] && (first[2] === 'maintenance' || second?.[2] === 'maintenance')
    })
  })
}
export function exclusiveLabel(name: string) {
  if (resourceKey.test(name)) return name
  return gitKey.test(name) ? '宿主管理的 Git 操作' : '原资源名待核实'
}
