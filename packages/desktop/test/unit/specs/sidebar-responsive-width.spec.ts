// The sidebar may not eat the editor when the window is narrow. Its rendered
// width is capped at `viewportWidth - MIN_EDITOR_WIDTH`, while the stored
// `sideBarWidth` preference survives every resize so widening the window
// restores the width the user chose.
//
// The cap is exercised through the exported pure helper and the store computed.
// The wiring in app.vue and sideBar/index.vue is asserted from source because
// mounting those components needs the whole Pinia/bridge graph.

import { describe, expect, it, beforeEach, afterEach, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { readFileSync } from 'fs'
import { resolve } from 'path'

// `@/store/layout` transitively loads `@/config`, which reads `window.path.sep`
// at import time. Stub the bridge surface before the hoisted imports evaluate.
vi.hoisted(() => {
  const w = globalThis as unknown as { window?: { path?: { sep: string } } }
  w.window ??= {}
  w.window.path ??= { sep: '/' }
})

import {
  MIN_EDITOR_WIDTH,
  clampSideBarWidth,
  sideBarWidthLimit,
  useLayoutStore
} from '@/store/layout'
import { attachSidebarDrag } from '@/components/sideBar/drag'

const RENDERER = resolve(__dirname, '../../../src/renderer/src')
const readSource = (relativePath: string): string =>
  readFileSync(resolve(RENDERER, relativePath), 'utf-8')

const setViewportWidth = (width: number): void => {
  Object.defineProperty(window, 'innerWidth', {
    configurable: true,
    writable: true,
    value: width
  })
}

const resizeTo = (width: number): void => {
  setViewportWidth(width)
  window.dispatchEvent(new Event('resize'))
}

let layoutStore: ReturnType<typeof useLayoutStore>

beforeEach(() => {
  localStorage.clear()
  // The narrowest window the shell allows is 550 logical pixels (tauri.conf
  // minWidth); start from a normal window and resize downwards in the tests.
  setViewportWidth(900)
  setActivePinia(createPinia())
  layoutStore = useLayoutStore()
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe('clampSideBarWidth', () => {
  it('keeps the editor at least MIN_EDITOR_WIDTH wide', () => {
    expect(MIN_EDITOR_WIDTH).toBe(320)
    // 900px leaves room for the whole 600px sidebar (limit 580, so capped);
    // 600px fits exactly the 280px preference; 550px caps it at 230.
    expect(clampSideBarWidth(280, 900)).toBe(280)
    expect(clampSideBarWidth(280, 600)).toBe(280)
    expect(clampSideBarWidth(280, 550)).toBe(230)
    expect(clampSideBarWidth(600, 900)).toBe(580)
    expect(clampSideBarWidth(600, 600)).toBe(280)
  })

  it('never renders narrower than the sidebar minimum', () => {
    // Below 540px the editor share would push the cap below 220, so the
    // sidebar's own minimum wins.
    expect(sideBarWidthLimit(400)).toBe(220)
    expect(clampSideBarWidth(100, 900)).toBe(220)
    expect(clampSideBarWidth(400, 550)).toBe(230)
  })
})

describe('effectiveSideBarWidth', () => {
  it('is 0 when hidden and 45 when collapsed', () => {
    expect(layoutStore.effectiveSideBarWidth).toBe(0)
    layoutStore.$patch({ showSideBar: true, rightColumn: '' })
    expect(layoutStore.effectiveSideBarWidth).toBe(45)
  })

  it('caps the expanded width at the 550/600/900 viewport tiers', () => {
    expect(layoutStore.viewportWidth).toBe(900)
    layoutStore.LISTEN_FOR_VIEWPORT()
    layoutStore.SET_SIDE_BAR_WIDTH(280)
    layoutStore.$patch({ showSideBar: true, rightColumn: 'files' })

    expect(layoutStore.effectiveSideBarWidth).toBe(280)
    resizeTo(600)
    expect(layoutStore.viewportWidth).toBe(600)
    expect(layoutStore.effectiveSideBarWidth).toBe(280)
    resizeTo(550)
    expect(layoutStore.viewportWidth).toBe(550)
    expect(layoutStore.effectiveSideBarWidth).toBe(230)
  })

  it('keeps the preferred width across a shrink and restores it on widening', () => {
    layoutStore.LISTEN_FOR_VIEWPORT()
    layoutStore.SET_SIDE_BAR_WIDTH(280)
    layoutStore.$patch({ showSideBar: true, rightColumn: 'files' })

    resizeTo(550)
    expect(layoutStore.effectiveSideBarWidth).toBe(230)
    expect(layoutStore.sideBarWidth).toBe(280)
    expect(localStorage.getItem('side-bar-width')).toBe('280')

    resizeTo(900)
    expect(layoutStore.effectiveSideBarWidth).toBe(280)
    expect(layoutStore.sideBarWidth).toBe(280)
  })

  it('caps a wide preference without forgetting it', () => {
    layoutStore.LISTEN_FOR_VIEWPORT()
    layoutStore.SET_SIDE_BAR_WIDTH(520)
    layoutStore.$patch({ showSideBar: true, rightColumn: 'files' })
    expect(layoutStore.effectiveSideBarWidth).toBe(520)

    resizeTo(600)
    expect(layoutStore.effectiveSideBarWidth).toBe(280)

    resizeTo(900)
    expect(layoutStore.effectiveSideBarWidth).toBe(520)
    expect(layoutStore.sideBarWidth).toBe(520)
  })

  it('installs the resize listener only once', () => {
    const addListenerSpy = vi.spyOn(window, 'addEventListener')
    layoutStore.LISTEN_FOR_VIEWPORT()
    layoutStore.LISTEN_FOR_VIEWPORT()

    const resizeRegistrations = addListenerSpy.mock.calls.filter((call) => call[0] === 'resize')
    expect(resizeRegistrations).toHaveLength(1)
  })
})

describe('sidebar drag events', () => {
  it('does not persist the capped width on a vertical-only handle movement', () => {
    layoutStore.LISTEN_FOR_VIEWPORT()
    setViewportWidth(550)
    window.dispatchEvent(new Event('resize'))
    layoutStore.SET_SIDE_BAR_WIDTH(480)
    layoutStore.$patch({ showSideBar: true, rightColumn: 'files' })
    expect(layoutStore.effectiveSideBarWidth).toBe(230)

    const handle = document.createElement('div')
    document.body.appendChild(handle)
    const onCommit = vi.fn((width: number) => layoutStore.CHANGE_SIDE_BAR_WIDTH(width))
    const detach = attachSidebarDrag(handle, {
      minWidth: 220,
      getStartWidth: () => layoutStore.effectiveSideBarWidth,
      onStart: vi.fn(),
      onPreview: vi.fn(),
      onCommit,
      onCancel: vi.fn(),
      onEnd: vi.fn()
    })

    handle.dispatchEvent(
      new MouseEvent('mousedown', { bubbles: true, button: 0, clientX: 230, clientY: 100 })
    )
    document.dispatchEvent(
      new MouseEvent('mousemove', { bubbles: true, clientX: 230, clientY: 110 })
    )
    document.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }))

    expect(onCommit).not.toHaveBeenCalled()
    expect(layoutStore.sideBarWidth).toBe(480)
    expect(localStorage.getItem('side-bar-width')).toBe('480')

    detach()
    handle.remove()
  })

  it('restores the preview and keeps the preference when the drag returns to its origin', () => {
    layoutStore.LISTEN_FOR_VIEWPORT()
    setViewportWidth(550)
    window.dispatchEvent(new Event('resize'))
    layoutStore.SET_SIDE_BAR_WIDTH(480)
    layoutStore.$patch({ showSideBar: true, rightColumn: 'files' })

    const handle = document.createElement('div')
    document.body.appendChild(handle)
    const onCommit = vi.fn((width: number) => layoutStore.CHANGE_SIDE_BAR_WIDTH(width))
    const onCancel = vi.fn()
    const previews: number[] = []
    const detach = attachSidebarDrag(handle, {
      minWidth: 220,
      getStartWidth: () => layoutStore.effectiveSideBarWidth,
      onStart: vi.fn(),
      onPreview: (width) => previews.push(width),
      onCommit,
      onCancel,
      onEnd: vi.fn()
    })

    handle.dispatchEvent(
      new MouseEvent('mousedown', { bubbles: true, button: 0, clientX: 230, clientY: 100 })
    )
    document.dispatchEvent(
      new MouseEvent('mousemove', { bubbles: true, clientX: 222, clientY: 100 })
    )
    document.dispatchEvent(
      new MouseEvent('mousemove', { bubbles: true, clientX: 230, clientY: 100 })
    )
    document.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }))

    expect(previews).toEqual([222, 230])
    expect(onCancel).toHaveBeenCalledTimes(1)
    expect(onCommit).not.toHaveBeenCalled()
    expect(layoutStore.sideBarWidth).toBe(480)
    expect(localStorage.getItem('side-bar-width')).toBe('480')

    detach()
    handle.remove()
  })

  it('commits only when the pointer actually moves horizontally', () => {
    layoutStore.LISTEN_FOR_VIEWPORT()
    setViewportWidth(900)
    layoutStore.SET_SIDE_BAR_WIDTH(280)
    layoutStore.$patch({ showSideBar: true, rightColumn: 'files' })

    const handle = document.createElement('div')
    document.body.appendChild(handle)
    const onCommit = vi.fn((width: number) => layoutStore.CHANGE_SIDE_BAR_WIDTH(width))
    const detach = attachSidebarDrag(handle, {
      minWidth: 220,
      getStartWidth: () => layoutStore.effectiveSideBarWidth,
      onStart: vi.fn(),
      onPreview: vi.fn(),
      onCommit,
      onCancel: vi.fn(),
      onEnd: vi.fn()
    })

    handle.dispatchEvent(
      new MouseEvent('mousedown', { bubbles: true, button: 0, clientX: 280, clientY: 100 })
    )
    document.dispatchEvent(
      new MouseEvent('mousemove', { bubbles: true, clientX: 300, clientY: 100 })
    )
    document.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }))

    expect(onCommit).toHaveBeenCalledWith(300)
    expect(layoutStore.sideBarWidth).toBe(300)

    detach()
    handle.remove()
  })
})

describe('window measurement wiring', () => {
  it('starts viewport tracking from app.vue after the layout listeners', () => {
    const app = readSource('pages/app.vue')
    const layoutAt = app.indexOf('layoutStore.LISTEN_FOR_LAYOUT()')
    const viewportAt = app.indexOf('layoutStore.LISTEN_FOR_VIEWPORT()')

    expect(layoutAt).toBeGreaterThan(-1)
    expect(viewportAt).toBeGreaterThan(layoutAt)
  })

  it('renders the capped width from the local drag preview', () => {
    const sideBar = readSource('components/sideBar/index.vue')

    expect(sideBar).toMatch(/layoutStore\.clampSideBarWidth\(sideBarViewWidth\.value\)/)
    expect(sideBar).toMatch(/attachSidebarDrag\(/)
    expect(sideBar).toMatch(/if \(!isDragging\)[\s\S]*sideBarViewWidth\.value = \+width/)
    const drag = readSource('components/sideBar/drag.ts')
    expect(drag).toMatch(/event\.clientX !== startX/)
    expect(drag).toMatch(/if \(!movedHorizontally \|\| currentWidth === startWidth\)/)
  })

  it('keeps the editor and its notifications on effectiveSideBarWidth', () => {
    expect(readSource('components/editorWithTabs/index.vue')).toMatch(
      /max-width.*effectiveSideBarWidth/
    )
    expect(readSource('components/editorWithTabs/notifications.vue')).toMatch(
      /max-width.*effectiveSideBarWidth/
    )
  })
})
