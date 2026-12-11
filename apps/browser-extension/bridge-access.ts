/** Only a host that explicitly confirms exclusive access may serve documents. */
export function hasExclusiveAccess(value: unknown): boolean {
  return (
    value !== null &&
    typeof value === 'object' &&
    'exclusiveAccess' in value &&
    value.exclusiveAccess === true
  );
}
