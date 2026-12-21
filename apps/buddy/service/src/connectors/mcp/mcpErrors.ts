import type { ConnectorErrorCode } from '../../../../shared/connectors/connectorState'
import { AuthorizationServerMismatchError, IssuerMismatchError, SdkError, SdkErrorCode, SdkHttpError, UnauthorizedError } from '@modelcontextprotocol/client'

export class McpClientError extends Error {
  readonly code: ConnectorErrorCode

  constructor(code: ConnectorErrorCode, options?: ErrorOptions) {
    super('MCP operation failed', options)
    this.name = 'McpClientError'
    this.code = code
  }
}

interface SessionErrorResponse {
  id?: unknown
  error: { code: unknown, message: unknown }
}

function sessionErrorResponse(error: SdkHttpError): SessionErrorResponse | undefined {
  if (typeof error.data.text !== 'string')
    return
  try {
    const response = JSON.parse(error.data.text)
    if (response?.jsonrpc === '2.0' && response.error && typeof response.error === 'object' && !('result' in response))
      return response
  }
  catch {}
}

function isUninitializedSession(response: SessionErrorResponse | undefined): boolean {
  return response?.error.code === -32000
    && (response.error.message === 'Bad Request: Server not initialized' || response.error.message === 'Server not initialized')
}

export function isMcpSessionRejection(error: unknown): boolean {
  if (!(error instanceof SdkHttpError) || (error.status !== 400 && error.status !== 404))
    return false
  const response = sessionErrorResponse(error)
  return response?.id === null && (error.status === 400
    ? isUninitializedSession(response)
    : response.error.code === -32001 && response.error.message === 'Session not found')
}

export function mcpErrorCode(error: unknown, fallback: ConnectorErrorCode = 'MCP_SERVER_UNAVAILABLE', hasHttpSession = false): ConnectorErrorCode {
  if (error instanceof McpClientError)
    return error.code
  if (error instanceof AuthorizationServerMismatchError || error instanceof IssuerMismatchError)
    return 'MCP_AUTHENTICATION_FAILED'
  if (error instanceof UnauthorizedError)
    return 'MCP_AUTHENTICATION_REQUIRED'
  if (error instanceof SdkHttpError) {
    if (hasHttpSession && (error.status === 404 || (error.status === 400 && isUninitializedSession(sessionErrorResponse(error)))))
      return 'MCP_SESSION_EXPIRED'
    if (error.status === 401)
      return 'MCP_AUTHENTICATION_REQUIRED'
    if (error.status === 403)
      return 'MCP_ACCESS_DENIED'
    if (error.status >= 500 && error.status < 600)
      return 'MCP_SERVER_UNAVAILABLE'
  }
  if ((error instanceof SdkError && error.code === SdkErrorCode.RequestTimeout) || (error instanceof Error && error.name === 'TimeoutError'))
    return 'MCP_REQUEST_TIMEOUT'
  if (error instanceof Error && 'code' in error && error.code === 'ENOENT')
    return 'MCP_COMMAND_NOT_FOUND'
  return fallback
}
