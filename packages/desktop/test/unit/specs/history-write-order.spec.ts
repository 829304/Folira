import { expect, it, vi } from 'vitest'
import { runDocumentOperation } from '@/tauri-bridge/document-operations'
import { noteDocumentStateRevision, saveDocument } from '@/tauri-bridge/save'

const { invoke, materialize } = vi.hoisted(() => ({ invoke: vi.fn(), materialize: vi.fn() }))
vi.mock('@tauri-apps/api/core', () => ({ invoke }))
vi.mock('@/services/imageUploadTasks', () => ({ materializePendingImageLocalsForSave: materialize }))

it('rejects stale bytes after asynchronous attachment preparation and queues restoration', async() => {
  let finish!: (text: string) => void
  materialize.mockImplementationOnce(() => new Promise<string>(resolve => { finish = resolve }))
  const file = {
    id: 'waiting',
    filename: 'a.md',
    pathname: '/docs/a.md',
    markdown: 'old',
    options: { revision: 0, stateRevision: 0 }
  }
  const saving = saveDocument(file, vi.fn())
  await vi.waitFor(() => expect(materialize).toHaveBeenCalledOnce())
  const restore = vi.fn(async() => true)
  const queued = runDocumentOperation(restore)
  expect(restore).not.toHaveBeenCalled()
  noteDocumentStateRevision(file.id, 1)
  finish('obsolete')
  expect(await saving).toBeNull()
  expect(invoke).not.toHaveBeenCalledWith('write_file', expect.anything())
  expect(await queued).toBe(true)
})

it('does not poison the queue after a failed move', async() => {
  await expect(runDocumentOperation(async() => { throw new Error('move') })).rejects.toThrow('move')
  await expect(runDocumentOperation(async() => 'next')).resolves.toBe('next')
})
