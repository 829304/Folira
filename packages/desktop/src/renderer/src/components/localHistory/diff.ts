export interface Change {
  kind: 'same' | 'removed' | 'added'
  text: string
}

// Keep long unchanged runs in one DOM node. Bound the LCS table to 4 MiB,
// falling back to a single replacement for very large unrelated middles.
export const lineDiff = (before: string, after: string): Change[] => {
  const a = before.split('\n')
  const b = after.split('\n')
  let start = 0
  let endA = a.length
  let endB = b.length
  while (start < endA && start < endB && a[start] === b[start]) start++
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA--
    endB--
  }
  const changes: Change[] = []
  const add = (kind: Change['kind'], text: string) => {
    const last = changes[changes.length - 1]
    if (last?.kind === kind) last.text += '\n' + text
    else changes.push({ kind, text })
  }
  if (start) add('same', a.slice(0, start).join('\n'))
  const width = endB - start + 1
  const cells = (endA - start + 1) * width
  if (cells > 1_000_000 || start === endA || start === endB) {
    if (endA > start) add('removed', a.slice(start, endA).join('\n'))
    if (endB > start) add('added', b.slice(start, endB).join('\n'))
  } else {
    const table = new Uint32Array(cells)
    const at = (i: number, j: number) => (i - start) * width + j - start
    for (let i = endA - 1; i >= start; i--) {
      for (let j = endB - 1; j >= start; j--) {
        table[at(i, j)] = a[i] === b[j]
          ? table[at(i + 1, j + 1)] + 1
          : Math.max(table[at(i + 1, j)], table[at(i, j + 1)])
      }
    }
    let i = start
    let j = start
    while (i < endA || j < endB) {
      if (i < endA && j < endB && a[i] === b[j]) {
        add('same', a[i++] ?? '')
        j++
      } else if (j === endB || (i < endA && table[at(i + 1, j)] >= table[at(i, j + 1)])) {
        add('removed', a[i++] ?? '')
      } else add('added', b[j++] ?? '')
    }
  }
  if (endA < a.length) add('same', a.slice(endA).join('\n'))
  return changes
}
