/** BulkWriter me-resolve WriteResult yang truthy; hanya error sungguhan yang dilempar. */
export function settleWrite(promise) {
  return promise.then(
    () => null,
    (error) => (error?.code === 6 ? null : error),
  );
}
