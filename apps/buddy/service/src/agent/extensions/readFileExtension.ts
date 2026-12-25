import type { ImageReadingMaterialWriter } from '../../images/ImageReadingMaterialStore'
import type { ImageReader, ImageReadingResult } from '../../images/ImageReadingService'
import type { ReadToolDetails, ReadToolOptions, ToolDefinition } from '../contracts/session'
import type { BuddyInProcessExtension } from './BuddyInProcessExtension'
import { Type } from 'typebox'
import { Check, Clone } from 'typebox/value'
import { filePaths } from '../../../../platform/filesystem/filePaths'
import { imageReadingRequest } from '../../images/imageReadingRequest'
import { imageReadingToolResult } from '../../images/imageReadingToolResult'
import { readImageSnapshot } from '../../images/imageResize'
import { projectReadHistory } from '../context/projectReadHistory'
import { READ_CONTENT_NOTICE } from '../files/readFileContent'
import { readFileSnapshot } from '../files/readFileSnapshot'
import { readTextFilePage } from '../files/readTextFilePage'
import { contextReaderFactory } from '../native/contextHandlers'

export const READ_FILE_EXTENSION = 'lexora-read-file'

interface BuddyReadToolDetails extends ReadToolDetails {
  imageReading?: Omit<Extract<ImageReadingResult, { kind: 'text' }>, 'text'>
  contentOmitted?: { format: string, sizeBytes: number }
  textMaterial?: ReturnType<typeof readTextFilePage>['details']['textMaterial'] & { path?: string, continuation?: 'unavailable' }
}

const readSchemas = {
  parameters: Type.Object({
    path: Type.String({ description: 'Path to the file to read (relative or absolute)' }),
    imagePurpose: Type.Optional(Type.Union([Type.Literal('understand'), Type.Literal('extract'), Type.Literal('document')], { description: 'understand (default): answer visual questions, including screenshots, selected controls, switch states, colors, shapes, charts, and mixed text/visual content. extract: verbatim text transcription only; appearance and UI states are omitted. document: document headings, reading order and table layout.' })),
    imageQuestion: Type.Optional(Type.String({ maxLength: 8192, description: 'Focused visual question for this image. The host also supplies the current user request. For multiple images or saved tool-image references, use lexora_image_read.' })),
    offset: Type.Optional(Type.Integer({ minimum: 0, description: 'Line number to start reading from (1-indexed; legacy 0 also starts at line 1)' })),
    limit: Type.Optional(Type.Integer({ minimum: 1, description: 'Maximum number of lines to read' })),
    cursor: Type.Optional(Type.Integer({ minimum: 0, description: 'UTF-16 position within the offset line, starting at 0. Use next.cursor to continue a long line without skipping text.' })),
  }),
  outputSchema: Type.Union([Type.String(), Type.Object({ type: Type.Literal('image'), data: Type.String(), mimeType: Type.String(), note: Type.String() })]),
}

export function createBuddyReadTool(cwd: string, options?: Pick<ReadToolOptions, 'autoResizeImages'>, readImage?: ImageReader, writeImageMaterial?: ImageReadingMaterialWriter) {
  // TypeBox's clone preserves schema metadata and isolates each tool's mutable definition.
  const { parameters, outputSchema } = Clone(readSchemas)
  const tool: ToolDefinition<typeof parameters, BuddyReadToolDetails | undefined> = {
    name: 'read',
    label: 'read',
    promptSnippet: 'Read file contents',
    outputSchema,
    constrainedSampling: { type: 'json_schema', strict: 'prefer' },
    parameters,
    description: 'Read one text file or image. For visual comparisons, send all images together to lexora_image_read; separate reads cannot compare pixels across images. Images use the configured image reader and may return a visual description instead of image bytes. Use understand for visual questions; extract only transcribes text and does not establish visual states. Text results include a UTF-16 range and exact next offset/cursor; use offset and limit for large files. BOM-marked UTF-16 is decoded. Recognized media, PDF, and archives return metadata only. Derived image text returns a bounded preview and a full-text path for continuation.',
    promptGuidelines: [
      'Use read for text and supported images. Use offset and limit for known locations in large files; follow the returned path and next offset/cursor to continue extracted image text without repeating image processing. Use a format-aware tool for other formats.',
      'For visual questions, use imagePurpose=understand and add any focused question in imageQuestion. For comparisons, inspect all relevant images together with lexora_image_read. Use extract only for text transcription; extracted labels do not establish colors, selections or switch states.',
    ],
    async execute(_toolCallId, input, signal, _onUpdate, context) {
      signal?.throwIfAborted()
      if (!Check(parameters, input))
        throw new Error('VALIDATION_FAILED')
      const path = filePaths.resolveInput(input.path, context.cwd || cwd)
      const snapshot = await readFileSnapshot(path, signal)
      if (snapshot.kind === 'omitted') {
        const { format, sizeBytes } = snapshot
        return {
          content: [{ type: 'text', text: `${format}, ${sizeBytes} bytes. ${READ_CONTENT_NOTICE}` }],
          details: { contentOmitted: { format, sizeBytes } },
        }
      }
      if (snapshot.kind === 'image' && readImage && context.model) {
        const result = await readImage({ operation: input.imagePurpose ?? 'understand', request: imageReadingRequest(context), question: input.imageQuestion ?? '', images: [{ reference: input.path, image: { type: 'image', data: snapshot.bytes.toString('base64'), mimeType: snapshot.mimeType } }], model: context.model, signal: signal ?? new AbortController().signal })
        const output = await imageReadingToolResult(result, [input.path], signal, writeImageMaterial)
        if (result.kind !== 'native')
          return output
        const [source] = result.images
        if (!source)
          throw new Error('IMAGE_READING_UNSUPPORTED')
        return { ...output, structuredContent: { ...source.image, note: source.note ?? '' } }
      }
      signal?.throwIfAborted()
      return snapshot.kind === 'text'
        ? readTextFilePage(snapshot.text, input)
        : readImageSnapshot(snapshot, context.model, signal, options?.autoResizeImages)
    },
  }
  return tool
}

export function createReadFileExtension(cwd: string, readImage?: ImageReader, writeImageMaterial?: ImageReadingMaterialWriter): BuddyInProcessExtension {
  return {
    name: READ_FILE_EXTENSION,
    factory: contextReaderFactory((pi) => {
      pi.registerTool(createBuddyReadTool(cwd, undefined, readImage, writeImageMaterial))
      pi.on('context', event => ({ messages: projectReadHistory(event.messages) }))
      pi.on('session_before_compact', ({ preparation }) => {
        preparation.messagesToSummarize = projectReadHistory(preparation.messagesToSummarize, { omitImages: true })
        preparation.turnPrefixMessages = projectReadHistory(preparation.turnPrefixMessages, { omitImages: true })
      })
    }),
  }
}
