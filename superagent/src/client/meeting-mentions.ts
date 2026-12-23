import { createContext } from 'react'

export const MeetingNavigation = createContext<{
  room: (project: string, id?: string, source?: string) => void
  runtime: (project: string, conversation: string) => void
} | undefined>(undefined)
export const invitesPlanner = (text: string) => /^(?:@总控[\s，、,]*)?@规划/.test(text.trim())

export interface MeetingMentionMatch {
  start: number
  end: number
  query: string
}

export function findMeetingMention(text: string, cursor: number): MeetingMentionMatch | null {
  const end = Math.max(0, Math.min(cursor, text.length))
  const before = text.slice(0, end)
  const start = before.lastIndexOf('@')
  if (start < 0) return null
  if (start > 0 && /[A-Za-z0-9_]/.test(before[start - 1]!)) return null
  const query = before.slice(start + 1)
  if (/\s/.test(query)) return null
  return { start, end, query }
}

export function applyMeetingMention(text: string, match: MeetingMentionMatch, handle: string): { text: string; cursor: number } {
  const before = text.slice(0, match.start)
  const after = text.slice(match.end)
  const mention = `@${handle}`
  const suffix = after.startsWith(' ') ? '' : ' '
  return {
    text: before + mention + suffix + after,
    cursor: before.length + mention.length + 1,
  }
}
