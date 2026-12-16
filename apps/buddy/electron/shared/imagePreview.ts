export interface OpenedImage {
  token: string
  src: string
  name: string
  mimeType: string
}

export interface ImagePreviewApi {
  open: (token: string, src: string, name?: string) => Promise<OpenedImage>
  release: (token: string) => Promise<void>
  save: (token: string) => Promise<'saved' | 'cancelled'>
}
