import { describe, expect, it } from 'vitest'
import { toastWidthForAvailable, toastWidthForEditor } from '@/services/notification'

describe('responsive notification width', () => {
  it('keeps 360px when the editor is wide', () => {
    expect(toastWidthForEditor(900)).toBe(360)
    expect(toastWidthForEditor(820)).toBe(360)
  })

  it('uses the middle tiers when the sidebar leaves less room', () => {
    expect(toastWidthForEditor(819)).toBe(320)
    expect(toastWidthForEditor(700)).toBe(320)
    expect(toastWidthForEditor(640)).toBe(320)
    expect(toastWidthForEditor(560)).toBe(300)
    expect(toastWidthForEditor(480)).toBe(300)
  })

  it('collapses to about 280px in a narrow editor', () => {
    expect(toastWidthForEditor(479)).toBe(280)
    expect(toastWidthForEditor(320)).toBe(280)
  })

  it('always leaves a 16px margin inside the editor and viewport', () => {
    expect(toastWidthForAvailable(900, 1280)).toBe(360)
    expect(toastWidthForAvailable(700, 1280)).toBe(320)
    expect(toastWidthForAvailable(340, 1280)).toBe(280)
    expect(toastWidthForAvailable(300, 1280)).toBe(268)
    expect(toastWidthForAvailable(300, 290)).toBe(258)
    expect(toastWidthForAvailable(189, 600)).toBe(157)
  })
})
