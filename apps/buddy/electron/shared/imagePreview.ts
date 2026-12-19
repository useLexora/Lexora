export interface OpenedImage {
  token: string
  src: string
  name: string
  mimeType: string
}

export interface ImagePreviewApi {
  open: (token: string, src: string, name?: string, windowName?: string) => Promise<OpenedImage>
  release: (token: string) => Promise<void>
  save: (token: string, png?: Uint8Array) => Promise<'saved' | 'cancelled'>
}
