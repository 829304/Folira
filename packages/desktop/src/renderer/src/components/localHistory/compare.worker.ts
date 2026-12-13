import { lineDiff } from './diff'

self.onmessage = ({ data }: MessageEvent<{ before: string; after: string }>) => {
  self.postMessage(lineDiff(data.before, data.after))
}
