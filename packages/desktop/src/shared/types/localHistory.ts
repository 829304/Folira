export interface LocalVersion {
  id: string
  time: number
  kind: 'manual' | 'auto' | 'before' | 'restore'
  size: number
}
