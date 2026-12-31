/** Bump on changes to host semantics, including adapters with immutable native profiles. */
export const HOST_RULE_VERSION = 9

type Rule = readonly [id: string, text: string | undefined] | false | undefined

/** Only the host names rules. Agent profiles, Skill and Prompt bodies are opaque ordered data. */
export function hostRules(...rules: Rule[]): string {
  const selected = new Map<string, string>()
  for (const rule of rules) {
    if (!rule || !rule[1]) continue
    const [id, text] = rule
    if (selected.has(id) && selected.get(id) !== text) throw new Error('宿主规则标识冲突：' + id)
    selected.set(id, text)
  }
  return [...selected.values()].join('\n')
}
