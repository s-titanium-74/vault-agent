/** Size the next cleanup operation in whole work units. Zero means defer. */
export function planCleanupBatch(
  remainingWrites: number,
  maxUnits: number,
  writesPerUnit: number,
  fixedWrites: number,
): number {
  return Math.max(
    0,
    Math.min(
      maxUnits,
      Math.floor((remainingWrites - fixedWrites) / writesPerUnit),
    ),
  );
}
