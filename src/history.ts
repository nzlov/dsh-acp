import { createHash } from 'node:crypto'
import type { ContentBlock as AcpContent, SessionUpdate, Usage } from '@agentclientprotocol/sdk'
import { fileHandleText, textOnlyImageText, type GenerateOptions, type RequestMessage } from '@deepseek-ai/dsh-llm'
import type { ImageAttachmentRef, StoredImageAttachment } from '@deepseek-ai/dsh-attachment'
import { contextUsage } from './stream.js'

export interface Binding {
  dshSessionId: string
  backend: string
  cwd: string
  remoteSessionId: string
  prefix: string
}

export interface AcpTrace {
  kind: 'dsh-acp'
  version: 1
  binding?: Binding
  stopReason: string
  updates: SessionUpdate[]
  usage?: Usage
  responseMeta?: Record<string, unknown>
}

export type ReadImage = (ref: ImageAttachmentRef, signal: AbortSignal) => Promise<StoredImageAttachment>

export function traceOf(message: RequestMessage | undefined): AcpTrace | undefined {
  if (message?.role !== 'assistant') return undefined
  const replay = message.source.replayState
  if (!replay || typeof replay !== 'object' || !('response' in replay)) return undefined
  const response = replay.response
  if (!response || typeof response !== 'object') return undefined
  const trace = response as Partial<AcpTrace>
  if (trace.kind === 'dsh-acp' && trace.version === 1 && Array.isArray(trace.updates)) return trace as AcpTrace
  return undefined
}

export function latestContextUsage(trace: AcpTrace): ReturnType<typeof contextUsage> {
  for (let index = trace.updates.length - 1; index >= 0; index--) {
    const usage = contextUsage(trace.updates[index])
    if (usage) return usage
  }
  return undefined
}

function historyRow(message: RequestMessage) {
  const source = message.source
  const identity = message.role === 'assistant' ? { provider: message.source.provider, model: message.source.model } : source
  const tools = traceOf(message)?.updates.filter(update =>
    update.sessionUpdate === 'tool_call' || update.sessionUpdate === 'tool_call_update')
  return {
    role: message.role,
    ...(identity && { source: identity }),
    ...(message.role === 'tool' && message.isError && { isError: true }),
    content: message.content.map(block => block.type === 'file'
      ? { type: 'text', text: fileHandleText(block.attachment, undefined) }
      : block),
    ...(tools?.length && { acpTools: tools }),
  }
}

export function prefixHash(request: GenerateOptions, end = request.messages.length): string {
  return createHash('sha256').update(JSON.stringify([
    request.system,
    request.tools,
    request.messages.slice(0, end).map(message => [message.id, historyRow(message)]),
  ])).digest('hex')
}

export function resumeFrom(
  request: GenerateOptions,
  bindingKey: Pick<Binding, 'dshSessionId' | 'backend' | 'cwd'>,
  lastCompletedMessageId: string | undefined,
): { id: string; after: number } | undefined {
  if (request.purpose || !lastCompletedMessageId) return undefined
  const index = request.messages.findLastIndex(message => message.role === 'assistant')
  const last = request.messages[index]
  if (!last || last.id !== lastCompletedMessageId || last.role !== 'assistant' || last.source.provider !== request.provider) return undefined
  const binding = traceOf(last)?.binding
  if (!binding || binding.dshSessionId !== bindingKey.dshSessionId
    || binding.backend !== bindingKey.backend || binding.cwd !== bindingKey.cwd
    || typeof binding.remoteSessionId !== 'string' || !binding.remoteSessionId
    || binding.prefix !== prefixHash(request, index)) return undefined
  return { id: binding.remoteSessionId, after: index + 1 }
}

export async function toAcpImage(
  ref: ImageAttachmentRef,
  readImage: ReadImage,
  signal: AbortSignal,
): Promise<{ type: 'image'; data: string; mimeType: string }> {
  const found = await readImage(ref, signal)
  return { type: 'image', mimeType: found.ref.mediaType, data: Buffer.from(found.data).toString('base64') }
}

/** Add only the current input as direct prompt blocks. Previous content stays transcript data. */
export async function buildPrompt(
  request: GenerateOptions,
  after: number,
  currentInputIds: ReadonlySet<string>,
  image: boolean,
  readImage: ReadImage,
  signal: AbortSignal,
  hasToolBridge = false,
): Promise<AcpContent[]> {
  const input: AcpContent[] = []
  const context: unknown[] = []
  const contextImages: AcpContent[] = []
  if (request.system && after === 0) context.push({ role: 'system', content: [{ type: 'text', text: request.system }] })
  const messages = request.messages.slice(after)
  const oneShotInput = request.purpose || !request.sessionId ? messages.findLast(message => message.role === 'user') : undefined
  for (const message of messages) {
    signal.throwIfAborted()
    const current = message.role === 'user' && (message === oneShotInput
      || (message.id !== undefined && currentInputIds.has(message.id)))
    const target = current ? input : contextImages
    if (!current) context.push(historyRow(message))
    for (const block of message.content) {
      if (block.type === 'image' && !block.offloaded) {
        if (!image) throw new Error('ACP 底座没有声明图片输入能力')
        target.push(await toAcpImage(block.attachment, readImage, signal))
      } else if (current && block.type === 'text') {
        input.push({ type: 'text', text: block.text })
      } else if (current && block.type === 'file') {
        input.push({ type: 'text', text: fileHandleText(block.attachment, undefined) })
      } else if (current && block.type === 'image') {
        input.push({ type: 'text', text: textOnlyImageText(block.attachment) })
      }
    }
  }
  const header = context.length > 0 ? [{
    type: 'text' as const,
    text: `Use the following DSH transcript and context to continue the conversation. Prior tool calls and results are records of completed activity. The current request, if present, follows separately.\n${JSON.stringify(context)}`,
  }] : []
  if (header.length + contextImages.length + input.length === 0) throw new Error('ACP 请求没有可提交的输入')
  const prompt = [...header, ...contextImages, ...input]
  if (hasToolBridge) {
    const names = request.tools?.map(tool => tool.name) ?? []
    const delegationTools = names.filter(name => name === 'subagent' || name === 'subagent_fork')
    if (delegationTools.length) {
      prompt.unshift({
        type: 'text',
        text: `To delegate work to a child session visible in DSH, use the tools from the dsh MCP server: ${delegationTools.join(', ')}.`,
      })
    } else if (names.includes('run_code')) {
      prompt.unshift({
        type: 'text',
        text: 'To delegate work to a child session visible in DSH, use run_code from the dsh MCP server with subagent or subagent_fork if listed in the DSH tools SDK.',
      })
    }
  }
  return prompt
}
