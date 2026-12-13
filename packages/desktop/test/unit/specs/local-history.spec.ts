import { describe, expect, it } from 'vitest'
import { lineDiff } from '@/components/localHistory/diff'

import { PAGE, pageText } from '@/components/localHistory/pages'

describe('large history previews', () => {
  it.each([5, 20, 64])('bounds the active preview for %i MiB and handles split surrogate pairs', size => {
    const first = 'a'.repeat(PAGE - 1) + '😀'
    const text = first + 'x'.repeat(size * 1024 * 1024 - first.length)
    expect(pageText(text, 0)).toBe(first)
    expect(pageText(text, 1)).toBe('x'.repeat(PAGE - 1))
    expect(pageText(text, text.length / PAGE - 1)).toHaveLength(PAGE)
  })

  it('limits short-line comparisons to a single page', () => {
    const page = pageText('x\n'.repeat(500000), 2)
    expect(page).toHaveLength(PAGE)
    expect(lineDiff(page, page.replaceAll('x', 'y')).length).toBeLessThanOrEqual(3)
  })
})

describe('local history line comparison', () => {
  it('retains internal matches and distinguishes removed lines from additions', () => {
    expect(lineDiff('A\nB\nC\nD', 'A\nX\nC\nY')).toEqual([
      { kind: 'same', text: 'A' },
      { kind: 'removed', text: 'B' },
      { kind: 'added', text: 'X' },
      { kind: 'same', text: 'C' },
      { kind: 'removed', text: 'D' },
      { kind: 'added', text: 'Y' }
    ])
  })

  it.each([
    ['', ''],
    ['', 'text'],
    ['a\n', 'a'],
    ['aa\n\nbb', 'aa\nbb\n'],
    ['测试\n文本\n测试', '测试\n测试\n测试'],
    ['same\n' + 'one\n'.repeat(1700), 'same\n' + 'two\n'.repeat(1300)]
  ])('keeps both sides reconstructible %#', (before, after) => {
    const changes = lineDiff(before, after)
    const without = (kind: string) => changes.filter(item => item.kind !== kind).map(item => item.text).join('\n')
    expect(without('added')).toBe(before)
    expect(without('removed')).toBe(after)
  })
})
