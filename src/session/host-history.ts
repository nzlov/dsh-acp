import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'
import { SessionLogOffset, type SessionSeq } from '@deepseek-ai/dsh-session/types'
import type { ContinuationCheckpoint } from './continuation-store.js'
import { inputSources, traceOf } from './history.js'

export class HostHistory {
  private nextSeq = SessionLogOffset(0)
  private readonly scheduledIds = new Set<string>()
  private readonly otherUserIds = new Set<string>()
  private readonly inputIds = new Set<string>()
  private committed = new Set<string>()
  private invalidatedAt?: SessionSeq
  private interrupted?: { seq: SessionSeq; turn: number }

  constructor(private readonly session: Session, private readonly routes: ReadonlyMap<string, unknown>) {}

  read(openTurnStartSeq: SessionSeq, lastStepStartSeq: SessionSeq | null, saved?: ContinuationCheckpoint) {
    const end = this.session.seq
    if (this.nextSeq < end) {
      for (const event of this.session.snapshotEvents(this.nextSeq, end)) this.record(event)
      this.nextSeq = end
    }

    const currentInputs = new Set<string>()
    const turnInputs = new Set<string>()
    const confirmedCommandIds = new Set<string>()
    let recoveryInput: { id: string; interruptedTurn: number } | undefined
    for (const event of this.session.snapshotEvents(SessionLogOffset(openTurnStartSeq), end)) {
      if (event.type === 'assistant/message' && this.session.isOwnSeq(event.seq)) {
        const binding = traceOf(event.data.message)?.binding
        if (binding?.dshSessionId === this.session.id) {
          for (const id of binding.confirmedCommandIds ?? []) confirmedCommandIds.add(id)
        }
      } else if (event.type === 'user/message' && this.isInput(event.data)) {
        const { id, source } = event.data
        turnInputs.add(id)
        if (source.kind === 'acp-recovery') recoveryInput = { id, interruptedTurn: source.interruptedTurn }
        if (source.kind === 'acp-command' && saved?.confirmedInputIds?.includes(id)) confirmedCommandIds.add(id)
        if (lastStepStartSeq === null || event.seq >= lastStepStartSeq) currentInputs.add(id)
      }
    }

    const checkpoint = saved && (this.invalidatedAt === undefined || this.invalidatedAt < saved.nextSeq) ? saved : undefined
    // An interruption before the saved checkpoint stays covered even if a later event invalidates it.
    const interruptedTurn = this.interrupted && (!saved || this.interrupted.seq >= saved.nextSeq)
      ? this.interrupted.turn : undefined
    return {
      currentInputs, turnInputs, confirmedCommandIds, recoveryInput,
      inputIds: this.inputIds, committed: this.committed, checkpoint, interruptedTurn,
    }
  }

  private isInput({ id, source }: SessionEvent<'user/message'>['data']): boolean {
    return inputSources.has(source.kind) || this.scheduledIds.has(id)
  }

  private record(event: SessionEvent): void {
    if (event.type === 'agent/inbox/spliced' && event.data.target === 'next-turn') {
      for (const { id, source } of event.data.inserted) {
        if (String(source.kind) !== 'schedule') continue
        this.scheduledIds.add(id)
        // Keep identity-based classification for logs that record the splice after admission.
        if (this.otherUserIds.delete(id)) this.inputIds.add(id)
      }
    } else if (event.type === 'user/message') {
      const { id } = event.data
      if (this.isInput(event.data)) {
        this.inputIds.add(id)
        this.otherUserIds.delete(id)
      } else if (!this.inputIds.has(id)) {
        this.otherUserIds.add(id)
      }
    } else if (this.session.isOwnSeq(event.seq)) {
      if (event.type === 'turn/end') {
        const { kind } = event.data.reason
        if (kind === 'aborted' || kind === 'interrupted') this.invalidate(event.seq)
        if (kind === 'interrupted') this.interrupted = { seq: event.seq, turn: event.data.turn }
        if (kind === 'completed') this.interrupted = undefined
      } else if (event.type === 'assistant/message') {
        const { message } = event.data
        if (!this.routes.has(message.source.provider) && message.content.some(block => block.type === 'text')) {
          this.invalidate(event.seq)
        } else if (traceOf(message)?.binding) {
          this.committed.add(message.id)
        }
      }
    }
  }

  private invalidate(seq: SessionSeq): void {
    this.invalidatedAt = seq
    this.committed = new Set()
  }
}
