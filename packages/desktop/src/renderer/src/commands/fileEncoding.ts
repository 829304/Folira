import { getEncodingName, type Encoding } from 'common/encoding'
import { delay } from '@/util'
import bus from '../bus'
import getCommandDescriptionById from './descriptions'
import { t } from '../i18n'
import type { EditorState } from '@/store/editor'
import { isUtf8Encoding } from '@/tauri-bridge/save'

interface EncodingSubcommand {
  id: string
  description: string
}

class FileEncodingCommand {
  id: string
  description: string
  placeholder: string
  subcommands: EncodingSubcommand[]
  subcommandSelectedIndex: number
  private _editorState: EditorState

  constructor(editorState: EditorState) {
    this.id = 'file.change-encoding'
    this.description = getCommandDescriptionById('file.change-encoding')
    this.placeholder = t('commandPalette.placeholders.selectOption')

    this.subcommands = []
    this.subcommandSelectedIndex = -1

    // Reference to editor state.
    this._editorState = editorState
  }

  run = async(): Promise<void> => {
    this.subcommands = []
    this.subcommandSelectedIndex = -1

    if (!this._editorState.currentFile) return

    const encodingObj = this._getCurrentEncoding()
    this.subcommandSelectedIndex = 0
    this.subcommands.push({
      id: 'current',
      description: `${getEncodingName(encodingObj)} - current`
    })

    // Only UTF-8 can be written by the WebView. The menu still has to show
    // what was read, and offer the one conversion the save path can perform.
    if (!isUtf8Encoding(encodingObj)) {
      this.subcommands.push({
        id: 'utf8',
        description: 'UTF-8 - convert on save'
      })
    }
  }

  execute = async(): Promise<void> => {
    // Timeout to hide the command palette and then show again to prevent issues.
    await delay(100)
    bus.emit('show-command-palette', this)
  }

  executeSubcommand = async(id: string): Promise<void> => {
    if (id === 'utf8') {
      // Route through the normal save prompt: the conversion is only written
      // after the user confirms the source and UTF-8 target.
      bus.emit('mt::editor-ask-file-save')
    }
  }

  unload = (): void => {
    this.subcommands = []
  }

  _getCurrentEncoding = (): Encoding => {
    const { _editorState } = this
    const { currentFile } = _editorState
    if (currentFile) {
      return currentFile.encoding as Encoding
    }
    return { encoding: '' }
  }
}

export default FileEncodingCommand
