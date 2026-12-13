// Serialize native dialogs, writes, moves and restore commits. A rejected
// operation must never prevent subsequent documents from being saved.
let tail: Promise<unknown> = Promise.resolve()
export const runDocumentOperation = <T>(operation: () => Promise<T>): Promise<T> => {
  const result = tail.then(operation)
  tail = result.catch(() => undefined)
  return result
}
