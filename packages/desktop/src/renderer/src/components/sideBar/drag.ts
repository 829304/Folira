/**
 * Mouse drag for the sidebar resize handle.
 *
 * Kept outside the SFC so the "vertical jitter is not a drag" rule can be
 * exercised with real DOM mouse events, without pulling the whole Pinia/bridge
 * graph into a component test.
 */
export interface SidebarDragOptions {
  minWidth: number
  getStartWidth: () => number
  onStart: () => void
  onPreview: (width: number) => void
  onCommit: (width: number) => void
  onCancel: () => void
  onEnd: () => void
}

export const attachSidebarDrag = (
  handle: HTMLElement,
  options: SidebarDragOptions
): (() => void) => {
  let dragging = false
  let startX = 0
  let startWidth = 0
  let currentWidth = 0
  let movedHorizontally = false

  const removeDocumentListeners = (): void => {
    document.removeEventListener('mousemove', handleMove, false)
    document.removeEventListener('mouseup', handleUp, false)
  }

  const handleMove = (event: MouseEvent): void => {
    if (!dragging) return
    // A vertical wobble on the handle must not turn into a zero-width drag:
    // that would persist the viewport-capped width over the user's preference.
    // Once a horizontal drag has started, coming back to the origin must still
    // move the preview back; it is only a no-op before the first horizontal
    // movement.
    if (event.clientX !== startX) {
      movedHorizontally = true
    } else if (!movedHorizontally) {
      return
    }
    currentWidth = startWidth + event.clientX - startX
    options.onPreview(currentWidth)
  }

  const handleUp = (): void => {
    if (!dragging) return
    dragging = false
    removeDocumentListeners()
    options.onEnd()
    // Returning to the origin is not a new preference. Persisting the capped
    // start width there would erase the user's wider saved choice.
    if (!movedHorizontally || currentWidth === startWidth) {
      options.onCancel()
      return
    }
    options.onCommit(Math.max(options.minWidth, currentWidth))
  }

  const handleDown = (event: MouseEvent): void => {
    if (event.button !== 0) return
    dragging = true
    startX = event.clientX
    startWidth = options.getStartWidth()
    currentWidth = startWidth
    movedHorizontally = false
    options.onStart()
    document.addEventListener('mousemove', handleMove, false)
    document.addEventListener('mouseup', handleUp, false)
  }

  handle.addEventListener('mousedown', handleDown, false)
  return () => {
    handle.removeEventListener('mousedown', handleDown, false)
    removeDocumentListeners()
  }
}
