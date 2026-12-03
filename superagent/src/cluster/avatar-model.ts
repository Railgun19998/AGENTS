/** Presentation-only avatar data never enters Agent profiles or approved execution snapshots. */
export const MAX_AVATAR_BYTES = 4 * 1024 * 1024
export const AVATAR_WIDTH = 256
export const AVATAR_HEIGHT = AVATAR_WIDTH
export const AVATAR_RADIUS = 24
export interface AvatarRef { revision: string }
export type AvatarCatalog = Record<string, AvatarRef>
export interface AvatarVersion { expected_revision: string | null }
export interface AvatarUpload extends AvatarVersion { name: string; data: string }
