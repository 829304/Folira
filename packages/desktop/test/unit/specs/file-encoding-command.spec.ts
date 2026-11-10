// The encoding menu must never pretend to change a tab's encoding. It only
// reports what was read and, for a legacy document, offers the one save
// conversion the bridge can actually perform.

import { beforeEach, describe, it, expect, vi } from 'vitest'
import FileEncodingCommand from '@/commands/fileEncoding'
import bus from '@/bus'

const commandFor = (encoding: string) => new FileEncodingCommand({
  currentFile: { encoding: { encoding, isBom: false } }
} as never)

describe('FileEncodingCommand', () => {
  beforeEach(() => {
    vi.restoreAllMocks()
  })

  it('shows nothing when there is no document', async() => {
    const command = new FileEncodingCommand({ currentFile: null } as never)
    await command.run()

    expect(command.subcommands).toEqual([])
    expect(command.subcommandSelectedIndex).toBe(-1)
  })

  it('shows the current legacy encoding and one UTF-8 conversion option', async() => {
    const command = commandFor('gbk')
    await command.run()

    expect(command.subcommands).toEqual([
      { id: 'current', description: 'Simplified Chinese (GBK) - current' },
      { id: 'utf8', description: 'UTF-8 - convert on save' }
    ])
  })

  it('does not offer a conversion for a UTF-8 document', async() => {
    const command = commandFor('utf8')
    await command.run()

    expect(command.subcommands).toEqual([
      { id: 'current', description: 'UTF-8 - current' }
    ])
  })

  it('routes the conversion choice through the save prompt', async() => {
    const emit = vi.spyOn(bus, 'emit')
    const command = commandFor('gbk')
    await command.executeSubcommand('utf8')

    expect(emit).toHaveBeenCalledWith('mt::editor-ask-file-save')
  })

  it('does not rewrite encoding metadata when the current item is chosen', async() => {
    const emit = vi.spyOn(bus, 'emit')
    const command = commandFor('gbk')
    await command.executeSubcommand('current')

    expect(emit).not.toHaveBeenCalled()
  })
})
