export const PAGE = 65536
export const pageText = (text: string, page: number) => {
  const offset = (index: number) => {
    const code = text.charCodeAt(index)
    return code >= 0xdc00 && code <= 0xdfff ? index + 1 : index
  }
  return text.slice(offset(page * PAGE), offset((page + 1) * PAGE))
}

export const canRestore = (confirmedAt: number, time: number, clicks: number) =>
  clicks <= 1 && time - confirmedAt >= 450
