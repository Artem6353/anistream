export const DEFAULT_KEY_PREFIX: string;
export const PREFIX_DISABLED_VALUES: string[];
export function normalizeKeyPrefix(raw: string | undefined | null): string;
export function resolveKeyPrefix(env?: Record<string, string | undefined>): string;
export function prefixedKey(key: string, prefix: string): string;
