// A source-mode (CodeMirror) index cursor: `{ anchor, focus }` in `{ line, ch }`
// coordinates. Carried by folder-search jumps and the source -> WYSIWYG handoff.
// Both `line` AND `ch` must be present numbers — otherwise the engine clamps a
// missing `ch` to 0 and restores the caret to the wrong column.
interface IndexPosition {
  line: number
  ch: number
}

export interface IndexCursor {
  anchor: IndexPosition
  focus: IndexPosition
}

const isIndexPosition = (pos: unknown): pos is IndexPosition => {
  const p = pos as { line?: unknown; ch?: unknown } | null
  return !!p && typeof p.line === 'number' && typeof p.ch === 'number'
}

export const isIndexCursor = (cursor: unknown): cursor is IndexCursor => {
  const c = cursor as { anchor?: unknown; focus?: unknown } | null
  return !!c && isIndexPosition(c.anchor) && isIndexPosition(c.focus)
}

interface CursorEditor {
  setSelection?: (selection: unknown) => boolean
  setCursor?: (cursor: unknown) => void
  setCursorByOffset: (cursor: IndexCursor) => boolean
}

interface BlockCursor {
  anchor?: { offset?: unknown } | null
  focus?: { offset?: unknown } | null
  anchorPath?: unknown
  focusPath?: unknown
}

const isBlockCursor = (cursor: unknown): cursor is BlockCursor =>
  !!cursor &&
  typeof cursor === 'object' &&
  Array.isArray((cursor as BlockCursor).anchorPath) &&
  Array.isArray((cursor as BlockCursor).focusPath)

const toTextSelection = (cursor: BlockCursor): {
  kind: 'text'
  anchor: { path: Array<string | number>; offset: number }
  focus: { path: Array<string | number>; offset: number }
} | null => {
  const anchorOffset = cursor.anchor?.offset
  const focusOffset = cursor.focus?.offset
  if (
    typeof anchorOffset !== 'number' ||
    typeof focusOffset !== 'number' ||
    !Number.isInteger(anchorOffset) ||
    !Number.isInteger(focusOffset)
  ) {
    return null
  }
  return {
    kind: 'text',
    anchor: { path: cursor.anchorPath as Array<string | number>, offset: anchorOffset },
    focus: { path: cursor.focusPath as Array<string | number>, offset: focusOffset }
  }
}

// Restore a persisted caret onto the live editor, picking the right engine API
// for the cursor's shape. An index cursor (`{ line, ch }`) must go through
// `setCursorByOffset`; a block-key cursor is a serialized text selection and
// goes through `setSelection`. The current Muya engine has no `setCursor`;
// keeping the legacy fallback only covers older host mocks.
export const applyCursor = (editor: CursorEditor, cursor: unknown): void => {
  if (isIndexCursor(cursor)) {
    editor.setCursorByOffset(cursor)
    return
  }
  if (!cursor) return

  if (isBlockCursor(cursor) && editor.setSelection) {
    const selection = toTextSelection(cursor)
    if (selection) {
      editor.setSelection(selection)
      return
    }
  }
  editor.setCursor?.(cursor)
}
