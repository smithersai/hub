/** Every ASCII key sorts below U+007F followed by anything, so DEL bounds an empty prefix too. */
export function scanEnd(prefix: string): string {
  return `${prefix}\u007f`
}
