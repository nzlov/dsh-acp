import { createHash, type Hash } from 'node:crypto'
import type { ContentBlock as AcpContent, SessionUpdate, Usage } from '@agentclientprotocol/sdk'
import { fileHandleText, textOnlyImageText, type GenerateOptions, type RequestMessage } from '@deepseek-ai/dsh-llm'
import type { ImageAttachmentRef, StoredImageAttachment } from '@deepseek-ai/dsh-attachment'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import { contextUsage } from '../usage/tokens.js'

type PromptContext = 'initial' | 'handoff'

export interface Binding {
  dshSessionId: string
  backend: string
  cwd: string
  remoteSessionId: string
  prefix: string
  prefixKind?: 'messages'
  pendingContext?: PromptContext
  confirmedCommandIds?: string[]
}

export interface AcpTrace {
  kind: 'dsh-acp'
  version: 1
  binding?: Binding
  stopReason: string
  updates: SessionUpdate[]
  activitiesRecorded?: true
  toolUpdatesHash?: string
  usage?: Usage
  responseModel?: string
}

function isToolUpdate(update: SessionUpdate): boolean {
  return update.sessionUpdate === 'tool_call' || update.sessionUpdate === 'tool_call_update'
}

// Complete activity records carry the tool details. Keep their fingerprint in the reply for prefix validation.
export function traceForReplay(trace: AcpTrace): AcpTrace {
  if (!trace.activitiesRecorded) return trace
  const tools = trace.updates.filter(isToolUpdate)
  if (tools.length === 0) return trace
  return {
    ...trace,
    updates: trace.updates.filter(update => !isToolUpdate(update)),
    toolUpdatesHash: createHash('sha256').update(JSON.stringify(tools)).digest('hex'),
  }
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
  const trace = traceOf(message)
  const tools = trace?.toolUpdatesHash ?? trace?.updates.filter(isToolUpdate)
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

export function prefixHash(request: GenerateOptions, end = request.messages.length, kind?: Binding['prefixKind']): string {
  return createHash('sha256').update(JSON.stringify([
    request.system,
    kind === 'messages' ? undefined : request.tools,
    request.messages.slice(0, end).map(message => [message.id, historyRow(message)]),
  ])).digest('hex')
}

/** Reuse the hashed bytes of an unchanged, frozen DSH request prefix. */
export class HistoryPrefix {
  private previous?: {
    system: string | undefined
    messages: readonly RequestMessage[]
    after: number
    hash: Hash
    digest: string
  }

  get(request: GenerateOptions, after: number): string {
    const { system, messages } = request
    // DSH freezes the assembled request and its message graph.
    if (!Object.isFrozen(request) || !Object.isFrozen(messages)) return prefixHash(request, after, 'messages')
    const previous = this.previous
    let start = 0
    if (previous && previous.system === system && previous.after <= after) {
      while (start < previous.after && previous.messages[start] === messages[start]) start++
      if (start !== previous.after) start = 0
      else if (start === after) return previous.digest
    }
    const hash = start > 0 && previous
      ? previous.hash.copy()
      : createHash('sha256').update(JSON.stringify([system, null]).slice(0, -1) + ',[')
    for (let index = start; index < after; index++) {
      const message = messages[index]
      if (index > 0) hash.update(',')
      hash.update(JSON.stringify([message.id, historyRow(message)]))
    }
    const digest = hash.copy().update(']]').digest('hex')
    this.previous = { system, messages, after, hash, digest }
    return digest
  }
}

export function resumeFrom(
  request: GenerateOptions,
  bindingKey: Pick<Binding, 'dshSessionId' | 'backend' | 'cwd'>,
  committed: ReadonlySet<string> | string | undefined,
): { id: string; after: number; pendingContext?: PromptContext } | undefined {
  if (request.purpose || !committed) return undefined
  const index = request.messages.findLastIndex(message => message.role === 'assistant' && message.id !== undefined
    && (typeof committed === 'string' ? message.id === committed : committed.has(message.id)))
  const last = request.messages[index]
  if (last?.role !== 'assistant' || last.source.provider !== request.provider) return undefined
  const binding = traceOf(last)?.binding
  if (!binding || binding.dshSessionId !== bindingKey.dshSessionId
    || binding.backend !== bindingKey.backend || binding.cwd !== bindingKey.cwd
    || typeof binding.remoteSessionId !== 'string' || !binding.remoteSessionId
    || binding.prefix !== prefixHash(request, index, binding.prefixKind)) return undefined
  return {
    id: binding.remoteSessionId, after: index + 1,
    ...(binding.pendingContext !== undefined && { pendingContext: binding.pendingContext }),
  }
}

export async function toAcpImage(
  ref: ImageAttachmentRef,
  readImage: ReadImage,
  signal: AbortSignal,
): Promise<{ type: 'image'; data: string; mimeType: string }> {
  const found = await readImage(ref, signal)
  return { type: 'image', mimeType: found.ref.mediaType, data: Buffer.from(found.data).toString('base64') }
}

export interface Continuation {
  kind: 'resume' | PromptContext
  contextKind?: PromptContext
  after: number
  currentInputIds: ReadonlySet<string>
  inputIds?: Pick<ReadonlySet<string>, 'has'>
  deliveredInputIds?: ReadonlySet<string>
  confirmedInputIds?: ReadonlySet<string>
  interruptedTurn?: number
  restartInputIds?: ReadonlySet<string>
  originalMessages?: readonly RequestMessage[]
  sessionEvents?: readonly SessionEvent[]
  initialDelegationId?: string
  hasToolBridge?: boolean
  injectDshPrompt?: boolean
  fits?: (prompt: AcpContent[]) => boolean
}

export const inputSources = new Set<string>([
  'user', 'user-question-reply', 'acp-command', 'agent-message', 'subagent-settled', 'goal', 'acp-recovery',
])

export function isCompactionCheckpoint(message: RequestMessage): boolean {
  return message.role === 'user' && ['compact-checkpoint', 'compaction'].includes(message.source?.kind ?? '')
}

export function continuationInputs(request: GenerateOptions, policy: Continuation): RequestMessage[] {
  const { kind, after, currentInputIds, inputIds, deliveredInputIds, confirmedInputIds, injectDshPrompt } = policy
  const messages = request.messages
  const oneShot = request.purpose || !request.sessionId ? messages.findLast(message => message.role === 'user') : undefined
  const seen = new Set(deliveredInputIds)
  if (kind === 'resume') {
    if (confirmedInputIds) {
      for (const id of confirmedInputIds) seen.add(id)
    } else {
      for (const message of messages.slice(0, after)) if (message.role === 'user' && message.id) seen.add(message.id)
    }
  }
  return messages.slice(kind === 'resume' ? after : 0).filter(message => {
    if (message.role !== 'user' || (injectDshPrompt === false && message.source?.kind === 'acp-recovery')) return false
    if (message === oneShot) return true
    const id = message.id
    if (!id || seen.has(id)) return false
    const current = currentInputIds.has(id)
    if (!current && (kind !== 'resume' || (inputIds ? !inputIds.has(id) : !inputSources.has(message.source?.kind ?? '')))) return false
    seen.add(id)
    return true
  })
}

function isAcpCommand(message: RequestMessage): boolean {
  return message.role === 'user' && message.source?.kind === 'acp-command'
}

/** An ACP command consumes its own prompt, including all of its argument text. */
export function nextPromptInputs(inputs: readonly RequestMessage[]): readonly RequestMessage[] {
  const commandIndex = inputs.findIndex(isAcpCommand)
  if (commandIndex === -1) return inputs
  return inputs.slice(0, commandIndex === 0 ? 1 : commandIndex)
}

function isDelegationTool(name: unknown): boolean {
  return name === 'subagent' || name === 'subagent_fork'
}

function delegationGuide(request: GenerateOptions): string | undefined {
  const names = request.tools?.map(tool => tool.name) ?? []
  const delegation = names.filter(isDelegationTool)
  if (delegation.length) return 'To delegate work to a child session visible in DSH, use the tools from the dsh MCP server: ' + delegation.join(', ') + '.'
  if (names.includes('run_code')) return 'To delegate work to a child session visible in DSH, use run_code from the dsh MCP server with subagent or subagent_fork if listed in the DSH tools SDK.'
  return undefined
}

const textBlock = (text: string): AcpContent => ({ type: 'text', text })
const handoffLimit = 4_096
const unresolved = /未决|未完成|未验证|未确认|尚未|仍待|有待|待(?:审批|确认|批准|验证|处理|发布|解决|补充)|\b(?:pending|unresolved|outstanding|blocked|awaiting|still needs?)\b/iu
const userConstraint = /不要|不得|禁止|不允许|不能|不可|必须|只能|请勿|拒绝|否决|放弃|已取消|\b(?:do not|don't|never|must|rejected|ruled out)\b/iu
const reportedProgress = /已(?:完成|通过|验证|确认|提交|生成|修复|创建|构建|检查|更新|写入|部署|委派)|\b(?:completed|finished|passed|verified|confirmed|committed|created|generated|fixed|built|validated|delegated)\b/iu
const proposal = /建议|考虑|打算|准备|计划|可以先|我会|\b(?:suggest|recommend|consider|propose|plan to|could|would|will)\b/iu

interface Excerpt {
  text: string
  priority: boolean
}

const emphasis = new RegExp(userConstraint.source + '|' + unresolved.source, 'giu')
const leadingConstraint = /^(?:不要|不得|禁止|不允许|不能|不可|必须|只能|请勿|do not|don't|never|must)$/iu

function priorityFragments(part: string): string[] {
  const ranges: { start: number; end: number }[] = []
  for (const match of part.matchAll(emphasis)) {
    const index = match.index
    const nearby = part.slice(Math.max(0, index - 96), index)
    const boundary = Math.max(nearby.lastIndexOf('，'), nearby.lastIndexOf(','), nearby.lastIndexOf('：'),
      nearby.lastIndexOf(':'), nearby.lastIndexOf('；'), nearby.lastIndexOf(';'))
    const start = boundary >= 0 ? index - nearby.length + boundary + 1
      : leadingConstraint.test(match[0]) ? index : index - nearby.length
    const end = Math.min(part.length, index + 360)
    const previous = ranges.at(-1)
    if (previous && start <= previous.end && end - previous.start <= 768) previous.end = end
    else ranges.push({ start, end })
  }
  return ranges.map(({ start, end }) => part.slice(start, end).trim())
}

function archiveExcerpts(lines: string[], keep: (text: string) => boolean, priority: (text: string) => boolean): Excerpt[] {
  return lines.flatMap(block => {
    const parts = block.length <= 768 ? [block] : block.split(/\n+|(?<=[。！？!?；;])\s*|(?<=\.)[ \t]+/u)
    return parts.flatMap(part => {
      const pieces = part.length > 768 && priority(part) ? priorityFragments(part) : [part]
      return pieces.filter(text => text.trim() && keep(text)).map(text => ({ text, priority: priority(text) }))
    })
  })
}

function checkpointExcerpts(lines: string[]): Excerpt[] {
  const checkpoint = lines.join('\n')
  const content = /<compacted-summary>([\s\S]*?)<\/compacted-summary>/u.exec(checkpoint)?.[1] ?? checkpoint
  return archiveExcerpts(content.trim().split(/\n(?=## )/u), () => true,
    part => unresolved.test(part) || userConstraint.test(part) || /^## (?:Pending Jobs|Critical Context)\b/u.test(part))
}

type HandoffExcerpts = {
  quotes?: Excerpt[]
  checkpoints?: Excerpt[]
  progress?: Excerpt[]
  validations?: Excerpt[]
}

const extractedHandoff = new WeakMap<RequestMessage, HandoffExcerpts>()
const textLines = (message: RequestMessage) => message.content.flatMap(block => block.type === 'text' ? [block.text] : [])

function messageExcerpts(message: RequestMessage): HandoffExcerpts {
  const cached = extractedHandoff.get(message)
  if (cached) return cached

  let result: HandoffExcerpts = {}
  if (isCompactionCheckpoint(message)) {
    result = { checkpoints: checkpointExcerpts(textLines(message)).reverse() }
  } else if (message.role === 'user' && ['user', 'user-question-reply'].includes(message.source?.kind ?? '')) {
    const attachments = message.content.flatMap(block =>
      block.type === 'file' || block.type === 'image' ? [`附件 ${block.attachment.name} (${block.attachment.attachmentId})`] : [])
    result = { quotes: archiveExcerpts(textLines(message).concat(attachments), () => true,
      part => unresolved.test(part) || userConstraint.test(part)) }
  } else if (message.role === 'assistant') {
    result = { progress: archiveExcerpts(textLines(message),
      part => !proposal.test(part) && (unresolved.test(part) || reportedProgress.test(part)),
      part => unresolved.test(part)) }
  } else if (message.role === 'tool' && !message.isError) {
    const validations = textLines(message).flatMap(text => {
      // Keep test runner counts without replaying the surrounding tool output.
      const counts = text.match(/^(?:#|ℹ) (?:pass|fail) \d+[ \t]*$/gmu)
      return counts?.length ? [{ text: counts.join('\n'), priority: false }] : []
    })
    result = { validations }
  }
  if (Object.isFrozen(message) && Object.isFrozen(message.content)) extractedHandoff.set(message, result)
  return result
}

function delegationReceipts(events: readonly SessionEvent[] = []): Map<string, Set<string>> {
  const calls = new Set<string>()
  const receipts = new Map<string, Set<string>>()
  const add = (callId: string, meta: unknown) => {
    if (typeof meta !== 'object' || meta === null || !('kind' in meta) || meta.kind !== 'activation'
      || !('name' in meta) || typeof meta.name !== 'string' || !/^[a-z][a-z0-9-]{0,31}$/u.test(meta.name)) return
    let names = receipts.get(callId)
    if (!names) receipts.set(callId, names = new Set())
    names.add(meta.name)
  }
  for (const event of events) {
    if (event.type === 'tool/call' && isDelegationTool(event.data.name)) {
      calls.add(event.data.callId)
    } else if (event.type === 'tool/result' && !event.data.message.isError && calls.has(event.data.message.source.callId)) {
      add(event.data.message.source.callId, event.data.meta)
    } else if (String(event.type) === 'tool/ptc-dispatch') {
      // PTC adds this log-only event through an optional DSH plugin.
      const data = event.data
      if ('rootCallId' in data && typeof data.rootCallId === 'string' && 'name' in data && isDelegationTool(data.name)
        && 'isError' in data && data.isError === false && 'meta' in data) add(data.rootCallId, data.meta)
    }
  }
  return receipts
}

function handoff(request: GenerateOptions, current: readonly RequestMessage[], policy: Continuation) {
  const seen = new Set<string | undefined>(current.map(message => message.id))
  // Keep later inputs for their own batch, even when this batch needs a handoff.
  for (const message of continuationInputs(request, policy)) seen.add(message.id)
  if (policy.initialDelegationId) seen.add(policy.initialDelegationId)
  for (const id of policy.restartInputIds ?? []) seen.add(id)
  const receipts = delegationReceipts(policy.sessionEvents)
  const originals = new Map(policy.originalMessages?.map(message => [message.id, message]))
  const quotes: Excerpt[] = []
  const checkpoints: Excerpt[] = []
  const progress: Excerpt[] = []
  const validations: Excerpt[] = []
  const instructions: string[] = []
  for (const message of request.messages.toReversed()) {
    if (message.id && seen.has(message.id)) continue
    if (message.id) seen.add(message.id)
    const extracted = messageExcerpts(message)
    if (extracted.quotes) quotes.push(...extracted.quotes)
    if (extracted.checkpoints) checkpoints.push(...extracted.checkpoints)
    if (extracted.progress) progress.push(...extracted.progress)
    if (message.role === 'system' && !instructions.length) instructions.push(...textLines(message))
    if (message.role === 'tool') {
      for (const name of receipts.get(message.source.callId) ?? []) {
        progress.push({ text: `DSH 已启动子代理 ${name}。`, priority: true })
      }
      if (message.isError) continue
      const original = originals.get(message.id)
      const attachments = original?.role === 'tool' ? original.content : message.content
      for (const block of attachments) {
        if (block.type === 'file' || block.type === 'image') {
          const { name, attachmentId } = block.attachment
          validations.push({ text: `产物 ${name ? `${name} (${attachmentId})` : attachmentId}`, priority: false })
        }
      }
      if (extracted.validations) validations.push(...extracted.validations)
    }
  }
  const base = 'DSH 会话交接\n' + (request.sessionId ? `完整记录留在 DSH 会话 ${request.sessionId}，需要时按消息或产物引用查阅。\n` : '')
    + (policy.interruptedTurn === undefined ? '' : `第 ${policy.interruptedTurn} 轮执行结果未知。继续前先核对原 DSH 会话记录。\n`)
    + '下列引文用于理解当前任务。按时间判断哪些要求仍有效，将未决事项保持为未决。'
  return {
    base,
    quotes,
    checkpoints,
    progress,
    validations,
    instructions: request.system ? [request.system] : instructions,
  }
}

type ExcerptSection = [label: string, entries: readonly Excerpt[], keepSourceOrder?: true]

function renderExcerpts(sections: readonly ExcerptSection[], limit: number): string {
  const selected = sections.map(() => new Set<Excerpt>())
  for (const priority of [true, false]) {
    for (const [index, [label, entries]] of sections.entries()) {
      const chosen = selected[index]
      for (const entry of entries) {
        if (entry.priority !== priority) continue
        const size = entry.text.length + (chosen.size === 0 ? label.length + 3 : 1)
        if (size > limit) continue
        chosen.add(entry)
        limit -= size
      }
    }
  }
  return sections.map(([label, entries, keepSourceOrder], index) => {
    const chosen = selected[index]
    if (!chosen.size) return ''
    const retained = entries.filter(entry => chosen.has(entry))
    const ordered = keepSourceOrder ? retained : retained.reverse()
    return '\n\n' + label + '\n' + ordered.map(entry => entry.text).join('\n')
  }).join('')
}

function restartEvidence(request: GenerateOptions, ids: ReadonlySet<string> | undefined, withContent: boolean): string {
  if (!ids?.size) return ''
  const messages = new Map<string | undefined, RequestMessage>(request.messages.map(message => [message.id, message]))
  let remaining = 2_048
  const evidence = [...ids].map(id => {
    const message = messages.get(id)
    if (!message || !withContent) return id
    const lines = message.content.flatMap(block => {
      if (block.type === 'text') return [block.text]
      if (block.type === 'file' || block.type === 'image') {
        const { name, attachmentId } = block.attachment
        return ['附件 ' + name + ' (' + attachmentId + ')']
      }
      return []
    })
    const heading = id + ' (' + (message.source?.kind ?? 'user') + ')'
    const selected = lines.filter(line => {
      if (line.length > remaining) return false
      remaining -= line.length
      return true
    })
    return [heading, ...selected].join('\n')
  })
  return 'DSH 会话 ' + request.sessionId + ' 的以下消息投递结果未知。请按消息 ID 核对原文、附件和操作结果。\n' + evidence.join('\n')
}

/** Build a native continuation or a bounded handoff using the DSH message projection. */
export async function buildContinuationPrompt(
  request: GenerateOptions,
  policy: Continuation,
  image: boolean,
  readImage: ReadImage,
  signal: AbortSignal,
  inputs: readonly RequestMessage[] = continuationInputs(request, policy),
): Promise<AcpContent[]> {
  const current = nextPromptInputs(inputs)
  const first = current[0]
  const command = first && isAcpCommand(first)
  if (command) {
    signal.throwIfAborted()
    // DSH may already have projected the command's trailing attachments into text handles.
    if (first.content[0]?.type !== 'text') throw new Error('ACP 指令消息必须以指令文本开头')
  }

  const input: AcpContent[] = []
  for (const message of current) {
    for (const block of message.content) {
      signal.throwIfAborted()
      if (block.type === 'text') input.push(textBlock(block.text))
      else if (block.type === 'file') input.push(textBlock(fileHandleText(block.attachment, undefined)))
      else if (block.type === 'image') {
        input.push(image && !block.offloaded ? await toAcpImage(block.attachment, readImage, signal) : textBlock(textOnlyImageText(block.attachment)))
      }
    }
  }
  const contextKind = policy.contextKind ?? policy.kind
  if (command || !input.length || policy.injectDshPrompt === false) return input
  const fits = policy.fits ?? (() => true)
  const evidence = restartEvidence(request, policy.restartInputIds, true)
  const evidenceRef = restartEvidence(request, policy.restartInputIds, false)
  if (contextKind === 'resume') {
    for (const context of [evidence, evidenceRef]) {
      if (context && fits([textBlock(context), ...input])) return [textBlock(context), ...input]
    }
    return input
  }

  const system = request.system ?? request.messages.findLast(message => message.role === 'system')?.content
    .flatMap(block => block.type === 'text' ? [block.text] : []).join('\n')
  const guide = policy.hasToolBridge ? delegationGuide(request) : undefined
  const prefix = guide ? [textBlock(guide)] : []
  if (contextKind === 'initial') {
    const prompt = [...(system ? [textBlock(system)] : []), ...prefix, ...input]
    return fits(prompt) ? prompt : input
  }

  const { base, quotes, checkpoints, progress, validations, instructions } = handoff(request, current, policy)
  const sections: ExcerptSection[] = [
    ['用户原话（含要求、未决事项及否定的方案）', quotes],
    ['DSH 压缩摘要', checkpoints],
    ['此前报告的进度和未决事项', progress],
    ['验证输出与产物', validations],
    ['当前 DSH 指引', archiveExcerpts(instructions, () => true, () => false), true],
  ]
  for (const context of new Set([evidence, evidenceRef, ''])) {
    const intro = context ? base + '\n\n' + context : base
    for (let limit = handoffLimit; limit >= 128; limit = Math.floor(limit / 2)) {
      const summary = intro + renderExcerpts(sections, limit)
      const prompt = [...prefix, textBlock(summary), ...input]
      if (fits(prompt)) return prompt
    }
    const referenceOnly = [textBlock(intro), ...input]
    if (fits(referenceOnly)) return referenceOnly
  }
  // A tight budget may only fit the current input. Keep it intact.
  return input
}
