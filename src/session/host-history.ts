import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'
import { SessionLogOffset, type SessionSeq, type TurnEndReason } from '@deepseek-ai/dsh-session/types'
import type { ContinuationCheckpoint } from './continuation-store.js'
import { inputSources, traceOf } from './history.js'

export function invalidatesContinuation(reason: TurnEndReason): boolean {
  return reason.kind === 'interrupted' || (reason.kind === 'aborted' && reason.reason.kind !== 'user')
}

export class HostHistory {
  private nextSeq = SessionLogOffset(0)
  private readonly scheduledIds = new Set<string>()
  private readonly otherUserIds = new Map<string, SessionSeq>()
  private readonly inputIds = new Map<string, SessionSeq>()
  private committed = new Set<string>()
  private invalidatedAt?: SessionSeq
  private cancelledAt?: SessionSeq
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
    // A human stop retires earlier pending inputs while leaving native bindings eligible.
    const cancelledAt = this.cancelledAt
    const resumeInputIds = cancelledAt === undefined ? this.inputIds : {
      has: (id: string) => (this.inputIds.get(id) ?? -1) > cancelledAt,
    }
    return {
      currentInputs, turnInputs, confirmedCommandIds, recoveryInput, resumeInputIds,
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
        const admittedAt = this.otherUserIds.get(id)
        if (admittedAt !== undefined) {
          this.otherUserIds.delete(id)
          this.inputIds.set(id, admittedAt)
        }
      }
    } else if (event.type === 'user/message') {
      const { id } = event.data
      if (this.isInput(event.data)) {
        if (!this.inputIds.has(id)) this.inputIds.set(id, event.seq)
        this.otherUserIds.delete(id)
      } else if (!this.inputIds.has(id) && !this.otherUserIds.has(id)) {
        this.otherUserIds.set(id, event.seq)
      }
    } else if (this.session.isOwnSeq(event.seq)) {
      if (event.type === 'turn/end') {
        const { reason, turn } = event.data
        if (invalidatesContinuation(reason)) this.invalidate(event.seq)
        if (reason.kind === 'aborted' && reason.reason.kind === 'user') this.cancelledAt = event.seq
        if (reason.kind === 'interrupted') this.interrupted = { seq: event.seq, turn }
        if (reason.kind === 'completed') this.interrupted = undefined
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
