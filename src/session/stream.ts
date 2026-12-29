import type { PromptResponse, SessionUpdate } from '@agentclientprotocol/sdk'
import { LlmError, type FinishReason, type StreamChunk } from '@deepseek-ai/dsh-llm'

export function finishReason(response: PromptResponse, steered = false): FinishReason {
  switch (response.stopReason) {
    case 'end_turn':
    case 'refusal':
      return { kind: 'stop' }
    case 'max_tokens':
      return { kind: 'max-tokens' }
    case 'cancelled':
      if (steered) return { kind: 'stop' }
      return { kind: 'aborted', failure: new LlmError('ACP 回合已取消', 'UNKNOWN').failure }
    case 'max_turn_requests':
      return { kind: 'error', failure: new LlmError('ACP 底座达到本轮请求次数上限', 'UNKNOWN').failure }
  }
}

export function persistentUpdates(update: SessionUpdate): boolean {
  return update.sessionUpdate === 'tool_call' || update.sessionUpdate === 'tool_call_update'
    || update.sessionUpdate === 'plan' || update.sessionUpdate === 'usage_update'
    || update.sessionUpdate === 'session_info_update'
}

export class TextBlocks {
  private nextIndex = 0
  private current?: { index: number; type: 'text' | 'reasoning'; text: string }

  *delta(type: 'text' | 'reasoning', text: string): Generator<StreamChunk> {
    if (!text) return
    if (this.current?.type !== type) {
      yield* this.end()
      this.current = { index: this.nextIndex++, type, text: '' }
      yield { type: 'block-start', blockType: type, index: this.current.index }
    }
    this.current.text += text
    yield { type: type === 'text' ? 'text-delta' : 'reasoning-delta', index: this.current.index, text }
  }

  *end(): Generator<StreamChunk> {
    const current = this.current
    if (!current) return
    this.current = undefined
    const { index, type, text } = current
    yield { type: 'block-end', index, block: { type, text } }
  }

  *block(block: Extract<StreamChunk, { type: 'block-end' }>['block']): Generator<StreamChunk> {
    yield* this.end()
    const index = this.nextIndex++
    yield { type: 'block-start', index, blockType: block.type }
    if (block.type === 'tool-call') {
      yield { type: 'tool-call-delta', index, id: block.id, name: block.name, argumentsDelta: block.arguments }
    }
    yield { type: 'block-end', index, block }
  }
}
