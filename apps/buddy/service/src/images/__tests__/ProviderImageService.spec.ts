import type { ProviderService } from '../../providers/ProviderService'
import type { ImageGenerationInput } from '../ImageGenerationGateway'
import { Buffer } from 'node:buffer'
import { PhotonImage } from '@silvia-odwyer/photon-node'
import { Check } from 'typebox/value'
import { describe, expect, it } from 'vitest'
import { createImageGenerationParameters } from '../imageGenerationToolParameters'
import { imageResponseDiagnostic } from '../imageHttpDiagnostic'
import { ProviderImageService } from '../ProviderImageService'
import { RoutedImageGateway } from '../RoutedImageGateway'

const png = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 0])
const providerId = 'image-fixture'
const modelId = 'image-model'
const agnes = 'https://apihub.agnes-ai.com/v1'

function input(overrides: Partial<ImageGenerationInput> = {}): ImageGenerationInput {
  return {
    prompt: 'a red teapot',
    inputImages: [],
    signal: new AbortController().signal,
    model: { id: 'chat-model', provider: providerId } as ImageGenerationInput['model'],
    ...overrides,
  }
}

function fixture(baseUrl: string, respond?: (url: string, init: RequestInit | undefined) => Response | Promise<Response>) {
  const requests: Array<{ url: string, headers: Headers, body: string | FormData }> = []
  const providers = {
    listModels: async () => [{ id: modelId, providerId, displayName: 'Image fixture', enabled: true, available: true, type: 'image-generation', api: 'openai-images' }],
    listProviders: async () => [{ id: providerId, enabled: true, status: 'available', baseUrl, requestHeaders: [] }],
    getCredentialMetadata: () => ({ type: 'api_key', revision: 1 }),
    prepareModelRequest: async () => ({ baseUrl, headers: { 'authorization': 'Bearer fixture-credential', 'content-type': 'application/json' } }),
  } as unknown as ProviderService
  const fetch: typeof globalThis.fetch = async (url, init) => {
    requests.push({ url: String(url), headers: new Headers(init?.headers), body: init?.body as string | FormData })
    if (respond)
      return respond(String(url), init)
    return new Response(JSON.stringify({ data: [{ b64_json: png.toString('base64') }] }), { headers: { 'content-type': 'application/json', 'x-request-id': 'req_fixture' } })
  }
  return { requests, providers, service: new ProviderImageService(providers, fetch) }
}

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}) {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } })
}

function jpegBytes(): Uint8Array {
  const image = new PhotonImage(Uint8Array.from([255, 0, 0, 255]), 1, 1)
  try {
    return image.get_bytes_jpeg(90)
  }
  finally {
    image.free()
  }
}

describe('provider image protocols', () => {
  it('preserves OpenAI Images generation and PNG response parsing', async () => {
    const f = fixture('https://images.example/v1/')
    const result = await f.service.generate(providerId, modelId, input({ output: { size: '1024x1024', quality: 'medium', background: 'transparent' } }))
    expect(f.requests).toHaveLength(1)
    expect(f.requests[0]!.url).toBe('https://images.example/v1/images/generations')
    expect(JSON.parse(f.requests[0]!.body as string)).toEqual({ model: modelId, prompt: 'a red teapot', n: 1, output_format: 'png', response_format: 'b64_json', size: '1024x1024', quality: 'medium', background: 'transparent' })
    expect(result).toEqual({ images: [{ bytes: new Uint8Array(png), mimeType: 'image/png' }], responseId: 'req_fixture' })
  })

  it('preserves OpenAI multipart editing without a JSON content type', async () => {
    const f = fixture('https://images.example/v1')
    await f.service.generate(providerId, modelId, input({ inputImages: [{ type: 'image', data: png.toString('base64'), mimeType: 'image/png' }] }))
    const request = f.requests[0]!
    expect(request.url).toBe('https://images.example/v1/images/edits')
    expect(request.headers.has('content-type')).toBe(false)
    const form = request.body as FormData
    expect(form.get('output_format')).toBe('png')
    expect(form.get('response_format')).toBe('b64_json')
    expect(form.get('n')).toBe('1')
    expect(Buffer.from(await (form.get('image[]') as File).arrayBuffer())).toEqual(png)
  })

  it.each([agnes, `${agnes}/`, 'https://api.agnes-ai.cn/v1'])('uses the Agnes protocol at %s without changing the requested model', async (baseUrl) => {
    const f = fixture(baseUrl)
    await f.service.generate(providerId, modelId, input())
    expect(JSON.parse(f.requests[0]!.body as string)).toEqual({ model: modelId, prompt: 'a red teapot', size: '1K', ratio: '1:1', extra_body: { response_format: 'b64_json' } })
    expect(f.requests[0]!.headers.get('content-type')).toBe('application/json')
  })

  it('sends Agnes reference images and geometry through the generations endpoint', async () => {
    const f = fixture(agnes)
    await f.service.generate(providerId, modelId, input({
      output: { resolution: '2K', aspectRatio: '3:2' },
      inputImages: [{ type: 'image', mimeType: 'image/png', data: png.toString('base64') }],
    }))
    expect(f.requests[0]!.url).toBe(`${agnes}/images/generations`)
    expect(JSON.parse(f.requests[0]!.body as string)).toEqual({
      model: modelId,
      prompt: 'a red teapot',
      size: '2K',
      ratio: '3:2',
      extra_body: { response_format: 'b64_json', image: [`data:image/png;base64,${png.toString('base64')}`] },
    })
  })

  it('preserves explicit pixel-size requests without inventing a conflicting ratio', async () => {
    const f = fixture(agnes)
    await f.service.generate(providerId, modelId, input({ output: { size: '1536x1024' } }))
    expect(JSON.parse(f.requests[0]!.body as string)).toEqual({ model: modelId, prompt: 'a red teapot', size: '1536x1024', extra_body: { response_format: 'b64_json' } })
  })

  it.each([{ quality: 'medium' as const }, { background: 'transparent' as const }])('rejects unsupported Agnes output before submitting: %j', async (output) => {
    const f = fixture(agnes)
    await expect(f.service.generate(providerId, modelId, input({ output }))).rejects.toMatchObject({ code: 'IMAGE_GENERATION_UNSUPPORTED' })
    expect(f.requests).toEqual([])
  })

  it('rejects mixed pixel and tier geometry and excessive references before submission', async () => {
    const f = fixture(agnes)
    await expect(f.service.generate(providerId, modelId, input({ output: { size: '1024x1024', resolution: '2K' } }))).rejects.toThrow('Pixel size cannot be combined')
    await expect(f.service.generate(providerId, modelId, input({ inputImages: Array.from({ length: 7 }, () => ({ type: 'image', mimeType: 'image/png', data: png.toString('base64') })) }))).rejects.toMatchObject({ code: 'IMAGE_GENERATION_UNSUPPORTED' })
    expect(f.requests).toEqual([])
  })

  it.each(['https://apihub.agnes-ai.com.example/v1', 'https://proxy.example/v1', 'https://apihub.agnes-ai.com/v1/another'])('does not guess an Agnes protocol for %s', async (baseUrl) => {
    const f = fixture(baseUrl)
    await f.service.generate(providerId, modelId, input())
    expect(JSON.parse(f.requests[0]!.body as string)).toEqual({ model: modelId, prompt: 'a red teapot', n: 1, output_format: 'png', response_format: 'b64_json' })
  })

  it('advertises and enforces the same provider-specific tool parameters', async () => {
    const f = fixture(agnes)
    const gateway = new RoutedImageGateway({
      native: { supports: () => false, generate: async () => { throw new Error('Unexpected native route') } },
      providers: f.providers,
      preferences: async () => ({ generate: { mode: 'selected', target: { kind: 'model', providerId, modelId }, fallbacks: [] } }),
    })
    const description = await gateway.describe({ model: input().model })
    expect(description.generate[0]!.support).toMatchObject({ qualities: ['auto'], backgrounds: ['auto'], resolutions: ['1K', '2K', '3K', '4K'] })
    const schema = createImageGenerationParameters(description)
    const args = { prompt: 'fixture', outputPath: 'fixture.png' }
    expect(Check(schema, args)).toBe(true)
    expect(Check(schema, { ...args, output: { resolution: '2K', aspectRatio: '16:9' } })).toBe(true)
    expect(Check(schema, { ...args, output: { size: '1536x1024' } })).toBe(true)
    expect(Check(schema, { ...args, output: { resolution: '2K', background: 'transparent' } })).toBe(false)
    expect(Check(schema, { ...args, output: { size: '1536x1024', resolution: '2K' } })).toBe(false)
    await expect(gateway.generate(input({ output: { quality: 'high' } }))).rejects.toMatchObject({ code: 'IMAGE_GENERATION_UNSUPPORTED' })
  })

  it('downloads a public png when the provider returns only a temporary url', async () => {
    const f = fixture('https://images.example/v1', (url, init) => {
      if (url.endsWith('/images/generations'))
        return jsonResponse({ data: [{ url: 'https://cdn.example/teapot.png' }] }, 200, { 'x-request-id': 'req_url' })
      expect(url).toBe('https://cdn.example/teapot.png')
      expect(new Headers(init?.headers).has('authorization')).toBe(false)
      return new Response(png, { headers: { 'content-type': 'image/png' } })
    })
    const result = await f.service.generate(providerId, modelId, input())
    expect(result).toEqual({ images: [{ bytes: new Uint8Array(png), mimeType: 'image/png' }], responseId: 'req_url' })
    expect(f.requests).toHaveLength(2)
  })

  it('prefers embedded png data when a url is also present', async () => {
    const f = fixture('https://images.example/v1', () => jsonResponse({ data: [{ b64_json: png.toString('base64'), url: 'https://cdn.example/teapot.png' }] }, 200, { 'x-request-id': 'req_both' }))
    const result = await f.service.generate(providerId, modelId, input())
    expect(result.responseId).toBe('req_both')
    expect(f.requests).toHaveLength(1)
  })

  it('follows a public redirect and refuses a private or non-https image url', async () => {
    const redirected = fixture('https://images.example/v1', (url) => {
      if (url.endsWith('/images/generations'))
        return jsonResponse({ data: [{ url: 'https://cdn.example/start' }] })
      if (url === 'https://cdn.example/start')
        return new Response(null, { status: 302, headers: { location: 'https://images.example/final.png' } })
      return new Response(png)
    })
    await expect(redirected.service.generate(providerId, modelId, input())).resolves.toMatchObject({ images: [{ mimeType: 'image/png' }] })
    expect(redirected.requests.map(request => request.url)).toEqual([
      'https://images.example/v1/images/generations',
      'https://cdn.example/start',
      'https://images.example/final.png',
    ])

    const blocked = fixture('https://images.example/v1', (url) => {
      if (url.endsWith('/images/generations'))
        return jsonResponse({ data: [{ url: 'https://cdn.example/start' }] })
      return new Response(null, { status: 302, headers: { location: 'https://127.0.0.1/secret.png' } })
    })
    await expect(blocked.service.generate(providerId, modelId, input())).rejects.toMatchObject({ code: 'IMAGE_GENERATION_INVALID_RESPONSE' })
    expect(blocked.requests).toHaveLength(2)

    for (const url of ['https://127.0.0.1/secret.png', 'http://10.1.2.3/teapot.png', 'http://cdn.example/teapot.png', 'https://localhost/teapot.png', 'https://user:secret@cdn.example/teapot.png', 'https://cdn.example:8443/teapot.png']) {
      const f = fixture('https://images.example/v1', () => jsonResponse({ data: [{ url }] }))
      await expect(f.service.generate(providerId, modelId, input())).rejects.toMatchObject({ code: 'IMAGE_GENERATION_INVALID_RESPONSE' })
      expect(f.requests).toHaveLength(1)
    }

    const sameOrigin = fixture('http://127.0.0.1:8000/v1', url => url.endsWith('/images/generations')
      ? jsonResponse({ data: [{ url: 'http://127.0.0.1:8000/files/teapot.png' }] })
      : new Response(png))
    await expect(sameOrigin.service.generate(providerId, modelId, input())).resolves.toMatchObject({ images: [{ mimeType: 'image/png' }] })
    expect(sameOrigin.requests).toHaveLength(2)

    const crossOriginPivot = fixture('http://127.0.0.1:8000/v1', (url) => {
      if (url.endsWith('/images/generations'))
        return jsonResponse({ data: [{ url: 'https://cdn.example/start' }] })
      return new Response(null, { status: 302, headers: { location: 'http://127.0.0.1:8000/secret.png' } })
    })
    await expect(crossOriginPivot.service.generate(providerId, modelId, input())).rejects.toMatchObject({ code: 'IMAGE_GENERATION_INVALID_RESPONSE' })
    expect(crossOriginPivot.requests).toHaveLength(2)
  })

  it('normalizes jpeg payloads from both b64_json and downloaded urls into png', async () => {
    const jpeg = jpegBytes()
    const fromB64 = fixture('https://images.example/v1', () => jsonResponse({ data: [{ b64_json: `data:image/jpeg;base64,${Buffer.from(jpeg).toString('base64')}` }] }))
    const b64Result = await fromB64.service.generate(providerId, modelId, input())
    expect(b64Result.images[0]!.mimeType).toBe('image/png')
    expect(Buffer.from(b64Result.images[0]!.bytes.subarray(0, 8))).toEqual(png.subarray(0, 8))

    const fromUrl = fixture('https://images.example/v1', url => url.endsWith('/images/generations')
      ? jsonResponse({ data: [{ url: 'https://cdn.example/teapot.jpg' }] })
      : new Response(jpeg, { headers: { 'content-type': 'image/jpeg' } }))
    const urlResult = await fromUrl.service.generate(providerId, modelId, input())
    expect(urlResult.images[0]!.mimeType).toBe('image/png')
    expect(Buffer.from(urlResult.images[0]!.bytes.subarray(0, 8))).toEqual(png.subarray(0, 8))
  })

  it('rejects oversized or non-image downloads and cancels unread bodies', async () => {
    let oversizedCancelled = false
    const oversized = fixture('https://images.example/v1', (url) => {
      if (url.endsWith('/images/generations'))
        return jsonResponse({ data: [{ url: 'https://cdn.example/big.png' }] })
      return new Response(new ReadableStream({
        cancel() { oversizedCancelled = true },
      }), { headers: { 'content-length': String(33 * 1024 * 1024) } })
    })
    await expect(oversized.service.generate(providerId, modelId, input())).rejects.toMatchObject({ code: 'IMAGE_GENERATION_RESPONSE_TOO_LARGE' })
    expect(oversizedCancelled).toBe(true)

    let failedCancelled = false
    const failedDownload = fixture('https://images.example/v1', (url) => {
      if (url.endsWith('/images/generations'))
        return jsonResponse({ data: [{ url: 'https://cdn.example/missing.png' }] })
      return new Response(new ReadableStream({
        cancel() { failedCancelled = true },
      }), { status: 404 })
    })
    await expect(failedDownload.service.generate(providerId, modelId, input())).rejects.toMatchObject({ code: 'IMAGE_GENERATION_INVALID_RESPONSE' })
    expect(failedCancelled).toBe(true)

    const invalid = fixture('https://images.example/v1', url => url.endsWith('/images/generations')
      ? jsonResponse({ data: [{ url: 'https://cdn.example/note.txt' }] })
      : new Response('not an image'))
    await expect(invalid.service.generate(providerId, modelId, input())).rejects.toMatchObject({ code: 'IMAGE_GENERATION_INVALID_RESPONSE' })

    const malformedJson = fixture('https://images.example/v1', () => new Response('<html>bad gateway</html>', { status: 200, headers: { 'content-type': 'text/html' } }))
    await expect(malformedJson.service.generate(providerId, modelId, input())).rejects.toMatchObject({ code: 'IMAGE_GENERATION_INVALID_RESPONSE' })
  })

  it('aborts an in-flight downloaded image stream when the signal cancels', async () => {
    const abort = new AbortController()
    let streamCancelled = false
    const f = fixture('https://images.example/v1', (url) => {
      if (url.endsWith('/images/generations'))
        return jsonResponse({ data: [{ url: 'https://cdn.example/slow.png' }] })
      return new Response(new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(png.subarray(0, 8))
        },
        cancel() {
          streamCancelled = true
        },
      }))
    })
    const pending = f.service.generate(providerId, modelId, input({ signal: abort.signal }))
    setTimeout(() => abort.abort(new DOMException('Aborted', 'AbortError')), 10)
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
    expect(streamCancelled).toBe(true)
  })

  it('retries without unsupported format parameters on both JSON and FormData requests and resets diagnostics', async () => {
    const jsonRetry = fixture('https://images.example/v1', (_url, init) => {
      const requested = JSON.parse(String(init?.body)) as { response_format?: string, output_format?: string }
      if (requested.response_format)
        return jsonResponse({ error: { message: 'UnsupportedParamsError: response_format is not supported' } }, 400)
      if (requested.output_format)
        return jsonResponse({ error: { code: 'unknown_parameter', param: 'output_format', message: 'Unknown parameter: output_format.' } }, 422)
      return jsonResponse({ data: [{ b64_json: png.toString('base64') }] }, 200, { 'x-request-id': 'req_retry' })
    })
    const result = await jsonRetry.service.generate(providerId, modelId, input())
    expect(result.responseId).toBe('req_retry')
    expect(jsonRetry.requests).toHaveLength(3)
    expect(JSON.parse(jsonRetry.requests[2]!.body as string)).not.toHaveProperty('response_format')
    expect(JSON.parse(jsonRetry.requests[2]!.body as string)).not.toHaveProperty('output_format')

    const formRetry = fixture('https://images.example/v1', (_url, init) => {
      const form = init?.body as FormData
      if (form.has('response_format'))
        return jsonResponse({ error: { code: 'unknown_parameter', param: 'response_format', message: 'Unknown parameter: response_format.' } }, 400)
      return jsonResponse({ data: [{ b64_json: png.toString('base64') }] }, 200, { 'x-request-id': 'req_form_retry' })
    })
    const formResult = await formRetry.service.generate(providerId, modelId, input({ inputImages: [{ type: 'image', data: png.toString('base64'), mimeType: 'image/png' }] }))
    expect(formResult.responseId).toBe('req_form_retry')
    expect(formRetry.requests).toHaveLength(2)
    expect((formRetry.requests[1]!.body as FormData).has('response_format')).toBe(false)
    expect((formRetry.requests[1]!.body as FormData).has('image[]')).toBe(true)

    const retryTransportFailure = fixture('https://images.example/v1', (_url, init) => {
      const requested = JSON.parse(String(init?.body)) as { response_format?: string }
      if (requested.response_format)
        return jsonResponse({ error: { code: 'unknown_parameter', param: 'response_format', message: 'Unknown parameter: response_format.' } }, 400, { 'x-request-id': 'req_400' })
      throw Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' })
    })
    const retryFailure = await retryTransportFailure.service.generate(providerId, modelId, input()).catch(error => error)
    expect(retryFailure).toMatchObject({
      code: 'IMAGE_GENERATION_FAILED',
      diagnostic: { stage: 'submitting', transportCode: 'ECONNREFUSED' },
    })
    expect(retryFailure.diagnostic).not.toHaveProperty('httpStatus')
    expect(retryFailure.diagnostic).not.toHaveProperty('providerParameter')
  })

  it('extracts a known rejected parameter without exposing provider response prose', () => {
    const diagnostic = imageResponseDiagnostic(new Response(null, { status: 400, headers: { 'content-type': 'application/json' } }), {
      error: { code: 'invalid_request', param: '', message: 'output_format is not supported by text image queue (private details)' },
    })
    expect(diagnostic).toMatchObject({ httpStatus: 400, providerCode: 'invalid_request', providerParameter: 'output_format' })
    expect(JSON.stringify(diagnostic)).not.toContain('private details')
    const quoted = imageResponseDiagnostic(new Response(null, { status: 400 }), {
      detail: 'UnsupportedParamsError: \'response_format\' is not supported for this model',
    })
    expect(quoted.providerParameter).toBe('response_format')
    const unknown = imageResponseDiagnostic(new Response(null, { status: 400 }), { error: { message: 'private-secret is not supported' } })
    expect(unknown).not.toHaveProperty('providerParameter')
  })
})
