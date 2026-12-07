/** Return an array item or throw when an invariant makes its absence invalid. */
export function requiredAt<T>(items: ArrayLike<T>, index: number): T {
  const item = items[index];
  if (item === undefined) throw new RangeError(`Expected an item at index ${index}.`);
  return item;
}
