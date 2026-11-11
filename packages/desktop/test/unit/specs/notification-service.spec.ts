import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import notification from '@/services/notification'

const card = (): HTMLElement => document.querySelector('.mt-notification') as HTMLElement
const closeButton = (): HTMLButtonElement => document.querySelector('.toast-close') as HTMLButtonElement
const actionButton = (): HTMLButtonElement => document.querySelector('.toast-action') as HTMLButtonElement
const live = (): HTMLElement => document.querySelector('.mt-notification-live') as HTMLElement

const click = (element: HTMLElement): void => {
  element.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }))
}

const settle = async(): Promise<void> => {
  await vi.advanceTimersByTimeAsync(200)
}

describe('right-bottom notification service', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
      return setTimeout(() => callback(performance.now()), 0)
    })
    notification.clear()
    document.body.innerHTML = ''
  })

  afterEach(() => {
    notification.clear()
    vi.advanceTimersByTime(200)
    vi.useRealTimers()
    vi.unstubAllGlobals()
    document.body.innerHTML = ''
  })

  it('sizes the stack from the editor width so the sidebar changes the tier', async() => {
    const editor = document.createElement('div')
    editor.className = 'editor-middle'
    editor.getBoundingClientRect = () => ({
      x: 0,
      y: 0,
      top: 0,
      left: 0,
      right: 700,
      bottom: 600,
      width: 700,
      height: 600,
      toJSON: () => ({})
    }) as DOMRect
    document.body.appendChild(editor)

    const result = notification.notify({ title: 'Width', time: 0 })
    await vi.advanceTimersByTimeAsync(0)

    const stack = document.querySelector('.mt-notification-stack') as HTMLElement
    expect(stack.style.getPropertyValue('--toast-width')).toBe('320px')
    notification.clear()
    await expect(result).resolves.toBe(false)
  })

  it('renders the icon, title, body and an always-visible close button', async() => {
    const result = notification.notify({
      title: 'A title',
      message: '<a href="https://example.test">A body</a>',
      time: 0
    })
    await vi.advanceTimersByTimeAsync(0)

    const element = card()
    expect(element).not.toBeNull()
    expect(element.querySelector('.toast-icon .toast-status-icon')).not.toBeNull()
    expect(element.querySelector('.toast-title')?.textContent).toBe('A title')
    expect(element.querySelector('.toast-body')?.textContent).toBe('A body')
    expect(closeButton().tagName).toBe('BUTTON')
    expect(closeButton().getAttribute('aria-label')).toBeTruthy()
    expect(closeButton().textContent).toContain('×')
    expect(actionButton().parentElement?.getAttribute('style')).toBeNull()
    expect(element.querySelector('.toast-actions')?.classList.contains('toast-actions')).toBe(true)
    expect(element.classList.contains('mt-confirm')).toBe(false)
    expect(element.querySelector('.notice-bg')).toBeNull()
    expect(element.querySelector('.fluent')).toBeNull()
    expect(result).toBeInstanceOf(Promise)

    closeButton().click()
    await expect(result).resolves.toBe(false)
    await settle()
  })

  it('shows the action button only for confirm notifications', async() => {
    const result = notification.notify({ title: 'Confirm me', time: 0, showConfirm: true })
    await vi.advanceTimersByTimeAsync(0)

    expect(card().classList.contains('mt-confirm')).toBe(true)
    expect(actionButton().textContent).toBeTruthy()
    click(actionButton())
    await expect(result).resolves.toBe(true)
    await settle()
  })

  it('resolves true only from the action button and disables controls on exit', async() => {
    const result = notification.notify({ title: 'Confirm', time: 0, showConfirm: true })
    await vi.advanceTimersByTimeAsync(0)
    click(actionButton())
    await expect(result).resolves.toBe(true)

    expect(closeButton().disabled).toBe(true)
    expect(actionButton().disabled).toBe(true)
    expect(card().hasAttribute('inert')).toBe(true)
    click(closeButton())
    click(actionButton())
    await expect(result).resolves.toBe(true)
    await settle()
    expect(card()).toBeNull()
  })

  it('resolves false on close, timeout and clear without leaving a hanging Promise', async() => {
    const closed = notification.notify({ title: 'close', time: 0, showConfirm: true })
    await vi.advanceTimersByTimeAsync(0)
    click(closeButton())
    await expect(closed).resolves.toBe(false)

    const timedOut = notification.notify({ title: 'timeout', time: 100, showConfirm: true })
    await vi.advanceTimersByTimeAsync(100)
    await expect(timedOut).resolves.toBe(false)

    const cleared = notification.notify({ title: 'clear', time: 0, showConfirm: true })
    await vi.advanceTimersByTimeAsync(0)
    notification.clear()
    await expect(cleared).resolves.toBe(false)
    await settle()
    expect(document.querySelectorAll('.mt-notification')).toHaveLength(0)
  })

  it('pauses the timer for hover and keyboard focus and resumes only after both leave', async() => {
    const result = notification.notify({ title: 'pause', time: 1000 })
    await vi.advanceTimersByTimeAsync(0)
    const element = card()

    element.dispatchEvent(new MouseEvent('mouseenter'))
    await vi.advanceTimersByTimeAsync(2000)
    expect(element.isConnected).toBe(true)

    element.dispatchEvent(new MouseEvent('mouseleave'))
    element.dispatchEvent(new FocusEvent('focusin', { bubbles: true }))
    await vi.advanceTimersByTimeAsync(2000)
    expect(element.isConnected).toBe(true)

    element.dispatchEvent(new FocusEvent('focusout', { bubbles: true, relatedTarget: document.body }))
    await vi.advanceTimersByTimeAsync(1000)
    await expect(result).resolves.toBe(false)
    await settle()
    expect(card()).toBeNull()
  })

  it('keeps one live region with title/body and no duplicate card role', async() => {
    notification.notify({ title: 'Announce title', message: 'Announce body', time: 0 })
    await vi.advanceTimersByTimeAsync(0)

    const region = live()
    expect(region).not.toBeNull()
    expect(region.getAttribute('aria-atomic')).toBe('true')
    expect(region.getAttribute('aria-live')).toBe('polite')
    expect(region.textContent).toContain('Announce title')
    expect(region.textContent).toContain('Announce body')
    expect(region.textContent).not.toContain('OK')
    expect(card().hasAttribute('role')).toBe(false)
    expect(document.querySelector('.mt-notification-stack')?.hasAttribute('aria-live')).toBe(false)
  })

  it('falls back to a primary toast for an unknown IPC type', async() => {
    const result = notification.notify({ title: 'unknown type', type: 'toString' as never, time: 0 })
    await vi.advanceTimersByTimeAsync(0)

    expect(card().classList.contains('mt-primary')).toBe(true)
    expect(live().getAttribute('aria-live')).toBe('polite')
    notification.clear()
    await expect(result).resolves.toBe(false)
  })

  it('uses assertive announcements for errors only', async() => {
    notification.notify({ title: 'Failure', type: 'error', time: 0 })
    await vi.advanceTimersByTimeAsync(0)

    expect(live().getAttribute('aria-live')).toBe('assertive')
    expect(live().getAttribute('role')).toBe('alert')
  })

  it('keeps multiple notifications in one stack in arrival order', async() => {
    notification.notify({ title: 'first', time: 0 })
    notification.notify({ title: 'second', time: 0 })
    await vi.advanceTimersByTimeAsync(0)

    const stack = document.querySelector('.mt-notification-stack') as HTMLElement
    expect(stack.querySelectorAll('.mt-notification')).toHaveLength(2)
    expect(stack.children[0].querySelector('.toast-title')?.textContent).toBe('first')
    expect(stack.children[1].querySelector('.toast-title')?.textContent).toBe('second')
    notification.clear()
    await settle()
  })

  it('sanitizes title and body but keeps safe links', async() => {
    notification.notify({
      title: '<script>window.pwned = 1</script>Safe',
      message: '<img src="x" onerror="window.pwned = 1"><a href="javascript:alert(1)">bad</a>',
      time: 0
    })
    await vi.advanceTimersByTimeAsync(0)

    expect(card().querySelector('script')).toBeNull()
    expect(card().querySelector('img')?.getAttribute('onerror')).toBeNull()
    expect(card().querySelector('a')?.getAttribute('href') ?? '').not.toContain('javascript')
    expect(live().textContent).toContain('Safe')
  })

  it('removes immediately when reduced motion is requested', async() => {
    vi.stubGlobal('matchMedia', (query: string) => ({
      matches: query.includes('prefers-reduced-motion'),
      media: query,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn()
    }))
    const result = notification.notify({ title: 'reduce', time: 0, showConfirm: true })
    await vi.advanceTimersByTimeAsync(0)
    click(actionButton())
    await expect(result).resolves.toBe(true)
    expect(card()).toBeNull()
  })
})
