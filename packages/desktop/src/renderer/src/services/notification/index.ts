import template from './index.html?raw'
import { getUniqueId } from '../../util'
import { sanitize, EXPORT_DOMPURIFY_CONFIG } from '../../util/dompurify'
import { t } from '../../i18n'
import './index.css'

export type NotificationType = 'primary' | 'error' | 'warning' | 'info'

const STATUS_ICON = (body: string): string =>
  `<svg class="toast-status-icon" viewBox="0 0 16 16" aria-hidden="true" focusable="false">${body}</svg>`

const ICON_HASH: Record<NotificationType, string> = {
  primary: STATUS_ICON(
    '<path d="M13.2 4.4 6.4 11.2 2.8 7.6" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/>'
  ),
  info: STATUS_ICON(
    '<circle cx="8" cy="8" r="6" fill="none" stroke="currentColor" stroke-width="1.5"/><path d="M8 7v4" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/><circle cx="8" cy="4.7" r="1" fill="currentColor"/>'
  ),
  warning: STATUS_ICON(
    '<path d="M8 1.7 15 14H1L8 1.7Z" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"/><path d="M8 6v4" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/><circle cx="8" cy="12" r=".9" fill="currentColor"/>'
  ),
  error: STATUS_ICON(
    '<circle cx="8" cy="8" r="6" fill="none" stroke="currentColor" stroke-width="1.5"/><path d="m5.6 5.6 4.8 4.8m0-4.8-4.8 4.8" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/>'
  )
}
const TYPE_HASH: Record<NotificationType, string> = {
  primary: 'mt-primary',
  error: 'mt-error',
  warning: 'mt-warn',
  info: 'mt-info'
}

const fillTemplate = (type: NotificationType, title: string, message: string): string => {
  // Use function replacements so a title/message containing `$&` is not
  // interpreted as a replacement pattern by String.replace.
  return template
    .replace(/\{\{icon\}\}/, () => ICON_HASH[type])
    .replace(/\{\{title\}\}/, () => sanitize(title, EXPORT_DOMPURIFY_CONFIG))
    .replace(/\{\{message\}\}/, () => sanitize(message, EXPORT_DOMPURIFY_CONFIG))
}

export interface NotifyOptions {
  time?: number
  title?: string
  message?: string
  type?: NotificationType
  showConfirm?: boolean
}

interface NoticeCacheEntry {
  cancel: () => void
}

interface NotificationService {
  name: string
  noticeCache: Record<string, NoticeCacheEntry>
  clear(): void
  notify(opts: NotifyOptions): Promise<boolean>
}

const TOAST_MARGIN = 16

/**
 * Width tiers keyed by the editor's usable width, not the window width: the
 * sidebar is 280px, so the same window can move a tier when it is toggled.
 */
export const toastWidthForEditor = (editorWidth: number): number => {
  if (!Number.isFinite(editorWidth) || editorWidth <= 0) return 360
  if (editorWidth >= 820) return 360
  if (editorWidth >= 640) return 320
  if (editorWidth >= 480) return 300
  return 280
}

export const toastWidthForAvailable = (editorWidth: number, viewportWidth: number): number => {
  const available = Number.isFinite(editorWidth) && editorWidth > 0 ? editorWidth : viewportWidth
  const tier = toastWidthForEditor(available)
  // A hard lower bound would win over the editor/viewport limits below and let
  // the toast cover the sidebar in a very narrow editor. Drop the tier all the
  // way to the space that remains instead.
  return Math.max(
    0,
    Math.min(tier, available - TOAST_MARGIN * 2, viewportWidth - TOAST_MARGIN * 2)
  )
}

let widthTrackingInstalled = false
let widthObserver: ResizeObserver | null = null
let observedEditor: Element | null = null
let editorWaitObserver: MutationObserver | null = null
let widthUpdateFrame: number | null = null

const editorWidth = (): number => {
  const editor = document.querySelector('.editor-middle') || document.querySelector('.editor-with-tabs')
  const width = editor?.getBoundingClientRect().width
  return typeof width === 'number' && width > 0 ? width : window.innerWidth
}

const applyToastWidth = (): void => {
  const stack = document.querySelector('.mt-notification-stack') as HTMLElement | null
  if (!stack) return
  const width = toastWidthForAvailable(editorWidth(), window.innerWidth)
  stack.style.setProperty('--toast-width', `${Math.round(width)}px`)
}

const scheduleWidthUpdate = (): void => {
  if (typeof requestAnimationFrame !== 'function') {
    applyToastWidth()
    return
  }
  if (widthUpdateFrame !== null) return
  widthUpdateFrame = requestAnimationFrame(() => {
    widthUpdateFrame = null
    applyToastWidth()
  })
}

const attachWidthObserver = (): boolean => {
  if (typeof ResizeObserver === 'undefined') return false
  const editor = document.querySelector('.editor-middle') || document.querySelector('.editor-with-tabs')
  if (!editor) return false
  if (observedEditor === editor) return true
  widthObserver?.disconnect()
  observedEditor = editor
  widthObserver = new ResizeObserver(scheduleWidthUpdate)
  widthObserver.observe(editor)
  editorWaitObserver?.disconnect()
  editorWaitObserver = null
  return true
}

const ensureWidthTracking = (): void => {
  if (widthTrackingInstalled) {
    attachWidthObserver()
    scheduleWidthUpdate()
    return
  }
  widthTrackingInstalled = true
  window.addEventListener('resize', scheduleWidthUpdate)
  attachWidthObserver()
  if (!observedEditor && typeof MutationObserver !== 'undefined') {
    // The first notification can arrive before the editor mounts. Stop watching
    // the body as soon as the editor exists; observing the whole editor subtree
    // for its lifetime would schedule a width update on every keystroke.
    editorWaitObserver = new MutationObserver(() => {
      if (attachWidthObserver()) scheduleWidthUpdate()
    })
    editorWaitObserver.observe(document.body, { childList: true, subtree: true })
  }
  scheduleWidthUpdate()
}

const ensureStack = (): HTMLElement => {
  let stack = document.querySelector('.mt-notification-stack') as HTMLElement | null
  if (!stack) {
    stack = document.createElement('div')
    stack.className = 'mt-notification-stack'
    document.body.appendChild(stack)
  }
  ensureWidthTracking()
  applyToastWidth()
  return stack
}

let liveRegion: HTMLElement | null = null

const ensureLiveRegion = (): HTMLElement => {
  if (!liveRegion || !document.body.contains(liveRegion)) {
    liveRegion = document.createElement('div')
    liveRegion.className = 'mt-notification-live'
    liveRegion.setAttribute('aria-atomic', 'true')
    document.body.appendChild(liveRegion)
  }
  return liveRegion
}

const prefersReducedMotion = (): boolean =>
  typeof window.matchMedia === 'function' &&
  window.matchMedia('(prefers-reduced-motion: reduce)').matches

const notification: NotificationService = {
  name: 'notify',
  noticeCache: {} as Record<string, NoticeCacheEntry>,
  clear() {
    Object.keys(this.noticeCache).forEach((key) => {
      this.noticeCache[key].cancel()
    })
  },
  notify({
    time = 10000,
    title = '',
    message = '',
    type = 'primary',
    showConfirm = false
  }: NotifyOptions): Promise<boolean> {
    const id = getUniqueId()
    const safeType = typeof type === 'string' && Object.hasOwn(TYPE_HASH, type)
      ? type
      : 'primary'
    const stack = ensureStack()
    const live = ensureLiveRegion()
    const fragment = document.createElement('div')
    fragment.innerHTML = fillTemplate(safeType, title, message)

    const noticeContainer = fragment.querySelector('.mt-notification') as HTMLElement
    const close = noticeContainer.querySelector('.toast-close') as HTMLButtonElement
    const action = noticeContainer.querySelector('.toast-action') as HTMLButtonElement
    const titleElement = noticeContainer.querySelector('.toast-title') as HTMLElement
    const bodyElement = noticeContainer.querySelector('.toast-body') as HTMLElement

    noticeContainer.classList.add(TYPE_HASH[safeType])
    if (showConfirm) noticeContainer.classList.add('mt-confirm')
    close.setAttribute('aria-label', t('dialog.close'))
    action.textContent = t('common.ok')

    let settled = false
    let timer: ReturnType<typeof setTimeout> | null = null
    let pausedByHover = false
    let pausedByFocus = false
    let resolveResult!: (confirmed: boolean) => void
    const result = new Promise<boolean>((resolve) => {
      resolveResult = resolve
    })
    const reduceMotion = prefersReducedMotion()

    const clearTimer = (): void => {
      if (timer) {
        clearTimeout(timer)
        timer = null
      }
    }

    const armTimer = (): void => {
      clearTimer()
      if (settled || pausedByHover || pausedByFocus) return
      if (typeof time === 'number' && Number.isFinite(time) && time > 0) {
        timer = setTimeout(() => finish(false), time)
      }
    }

    const pauseTimer = (): void => {
      clearTimer()
    }

    const resumeTimer = (): void => {
      if (settled || pausedByHover || pausedByFocus || timer) return
      armTimer()
    }

    const cleanup = (): void => {
      noticeContainer.removeEventListener('mouseenter', handleMouseEnter)
      noticeContainer.removeEventListener('mouseleave', handleMouseLeave)
      noticeContainer.removeEventListener('focusin', handleFocusIn)
      noticeContainer.removeEventListener('focusout', handleFocusOut)
      close.removeEventListener('click', handleClose)
      action.removeEventListener('click', handleAction)
      noticeContainer.remove()
      delete notification.noticeCache[id]
    }

    const finish = (confirmed: boolean): void => {
      if (settled) return
      settled = true
      clearTimer()
      resolveResult(confirmed)
      noticeContainer.querySelectorAll('button').forEach((button) => {
        ;(button as HTMLButtonElement).disabled = true
      })
      noticeContainer.setAttribute('inert', '')
      noticeContainer.classList.add('is-leaving')
      if (reduceMotion) {
        cleanup()
      } else {
        setTimeout(cleanup, 150)
      }
    }

    const handleMouseEnter = (): void => {
      pausedByHover = true
      pauseTimer()
    }

    const handleMouseLeave = (): void => {
      pausedByHover = false
      resumeTimer()
    }

    const handleFocusIn = (): void => {
      pausedByFocus = true
      pauseTimer()
    }

    const handleFocusOut = (event: FocusEvent): void => {
      const next = event.relatedTarget as Node | null
      if (next && noticeContainer.contains(next)) return
      pausedByFocus = false
      resumeTimer()
    }

    const handleClose = (event: MouseEvent): void => {
      event.preventDefault()
      event.stopPropagation()
      finish(false)
    }

    const handleAction = (event: MouseEvent): void => {
      event.preventDefault()
      event.stopPropagation()
      if (!showConfirm) return
      finish(true)
    }

    noticeContainer.addEventListener('mouseenter', handleMouseEnter)
    noticeContainer.addEventListener('mouseleave', handleMouseLeave)
    noticeContainer.addEventListener('focusin', handleFocusIn)
    noticeContainer.addEventListener('focusout', handleFocusOut)
    close.addEventListener('click', handleClose)
    action.addEventListener('click', handleAction)

    notification.noticeCache[id] = { cancel: () => finish(false) }
    stack.appendChild(noticeContainer)
    // Keep the newest toast actionable when the stack is taller than the window.
    stack.scrollTop = stack.scrollHeight

    // One announcement region for all cards. Cards themselves carry no live
    // role, so screen readers do not read the title/body twice.
    live.setAttribute('aria-live', safeType === 'error' ? 'assertive' : 'polite')
    live.setAttribute('role', safeType === 'error' ? 'alert' : 'status')
    live.textContent = [titleElement.textContent, bodyElement.textContent]
      .filter((text): text is string => !!text)
      .join('\n')

    if (reduceMotion || typeof requestAnimationFrame !== 'function') {
      noticeContainer.classList.add('is-visible')
    } else {
      requestAnimationFrame(() => noticeContainer.classList.add('is-visible'))
    }

    armTimer()
    return result
  }
}

export default notification
