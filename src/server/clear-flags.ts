/** Only explicit true may clear/close. Strings like "false" must never count as true. */
export function asClearFlag(value: unknown): boolean {
  return value === true;
}
