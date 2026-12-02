import type { Context } from '@deepseek-ai/cordis'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { Remote, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import type { AgentBackend, BackendSession } from '../acp/backend.js'
import type { ChildSessionPage, ChildSessionQuery, ChildSessionSummary } from '../acp/child-session.js'
import type { ChildSessionStore } from '../session/child-sessions.js'

interface Config {
  store: ChildSessionStore
  backendFor(provider: string): AgentBackend | undefined
  activeSession?(hostId: string, provider: string, sessionId: string): BackendSession | undefined
}

export class AcpChildSessionController extends TypertRemoteService {
  constructor(ctx: Context, private readonly config: Config) {
    super(ctx, 'acpChildSession')
  }

  @Remote({ resources: { session: (sessionId: SessionId) => sessionId } })
  list(sessionId: SessionId, signal: AbortSignal): ChildSessionSummary[] {
    signal.throwIfAborted()
    return this.config.store.list(sessionId)
  }

  @Remote({ resources: { session: (sessionId: SessionId) => sessionId } })
  async read(sessionId: SessionId, query: ChildSessionQuery, signal: AbortSignal): Promise<ChildSessionPage | null> {
    return this.config.store.read(sessionId, query, signal, async ({ owner, reference }) => {
      const backend = this.config.backendFor(owner.provider)
      if (backend?.fingerprint !== owner.backend) return
      const active = this.config.activeSession?.(sessionId, owner.provider, owner.parentId)
      const snapshot = await active?.readChildSession?.(reference, signal)
      if (snapshot) return snapshot
      return backend.readChildSession?.(owner.parentId, reference, owner.cwd, signal)
    })
  }
}
