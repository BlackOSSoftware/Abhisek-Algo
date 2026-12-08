/** Explicit on values may clear/close. "false"/0/empty must never count as true. */
export function asClearFlag(value: unknown): boolean {
  if (value === true || value === 1) return true;
  if (typeof value === "string") return value.trim().toLowerCase() === "true";
  return false;
}
