declare module '*.css' {
  const styles: string
  export default styles
}

// DSH Web supplies these shared modules to client bundles.
declare module 'react-dom' {
  import type { ReactNode, ReactPortal } from 'react'

  export function createPortal(children: ReactNode, container: Element | DocumentFragment): ReactPortal
}

declare module '@deepseek-ai/dsh-client-ui-primitives' {
  import type { ButtonHTMLAttributes, ComponentPropsWithRef, ComponentType, ReactElement, ReactNode, RefObject } from 'react'

  export interface IconProps {
    size?: number
    className?: string
    'aria-hidden'?: boolean
  }

  export const Button: ComponentType<ButtonHTMLAttributes<HTMLButtonElement> & {
    variant?: 'primary' | 'ghost' | 'outline' | 'toolbar'
    size?: 'md' | 'sm'
    icon?: ReactNode
  }>
  export function SegmentedTabs<Value extends string>(props: {
    items: readonly [{ value: Value; label: ReactNode; id: string; panelId: string }, ...{ value: Value; label: ReactNode; id: string; panelId: string }[]]
    value: Value
    onChange(value: Value): void
    label: string
    size?: 'md' | 'sm'
  }): ReactNode
  export const MenuSurface: ComponentType<ComponentPropsWithRef<'div'>>
  export const IconChevronDownOutlineRegular: ComponentType<IconProps>
  export const IconGaugeOutlineRegular: ComponentType<IconProps>
  export const IconRefreshOutlineRegular: ComponentType<IconProps>
  export const Tooltip: ComponentType<{
    label: string | (() => string)
    side?: 'top' | 'bottom' | 'left' | 'right'
    align?: 'start' | 'center' | 'end'
    delayMs?: number
    disabled?: boolean
    portal?: boolean
    children: ReactElement
  }>
  export const Switch: ComponentType<{
    label: string
    checked: boolean
    disabled?: boolean
    onChange(checked: boolean): void
  }>
  export function useDismissOnOutsidePointer(
    trigger: RefObject<HTMLElement>, open: boolean, setOpen: (open: boolean) => void, panel: RefObject<HTMLElement>,
  ): void
}

// The browser uses the rc.5 Conversation registry and Chat tool-node shape.
declare module '@deepseek-ai/dsh-client-ui-conversation/client' {
  import type { PartialArguments } from '@deepseek-ai/dsh-util-values'

  export interface SessionEventLike {
    readonly type: string
    readonly seq: number
    readonly time: number
    readonly surfaceOp?: string
    readonly data: unknown
  }

  interface LocationBoundary {
    readonly status: 'open' | 'closed' | 'unknown'
    readonly end: SessionEventLike | undefined
  }

  interface TurnLocation extends LocationBoundary {
    readonly turn: number
    readonly data: { get<Value>(key: string): Readonly<Value> | undefined }
  }

  interface StepLocation extends LocationBoundary {
    readonly step: number
  }

  export type ConversationLocation =
    | { readonly kind: 'session' | 'unresolved' }
    | { readonly kind: 'turn'; readonly turn: TurnLocation }
    | { readonly kind: 'step'; readonly turn: TurnLocation; readonly step: StepLocation }

  export interface ConversationMatch {
    readonly event: SessionEventLike
    readonly location: ConversationLocation
    readonly role: 'start' | 'update'
  }

  type ConversationStartMatch = ConversationMatch & { readonly role: 'start' }

  export interface ConversationNodeContext<State> {
    readonly key: string
    readonly id: string
    readonly start: ConversationStartMatch | undefined
    readonly matches: readonly ConversationMatch[]
    readonly state: State | undefined
    readonly current: ReadonlyMap<string, ConversationViewNode | null>
  }

  interface ToolCallHead {
    callId: string
    name: string
    args: PartialArguments
    time: number
    subCalls: readonly ToolCallBlock[]
  }

  type RunningToolCall = ToolCallHead & { turn: number; step: number } & (
    | { phase: 'preparing' }
    | { phase: 'start'; argsRaw: string }
  )

  type ToolResultNode = ToolCallHead & {
    kind: 'tool-result'
    seq: number
    call: { name: string; argsRaw: string } | null
    callTime: number | null
    content: readonly { type: 'text'; text: string }[]
    isError: boolean
    error?: { name: string; code: string }
    meta?: unknown
  }

  export type ToolCallBlock = RunningToolCall | ToolResultNode

  export interface ConversationViewNode {
    readonly key: string
    readonly id: string
    readonly kind: 'tool-call'
    readonly target: 'chat'
    readonly anchorSeq: number
    readonly location: ConversationLocation
    readonly visibility: 'visible' | 'hidden'
    readonly data: { readonly root: ToolCallBlock }
  }

  export interface ConversationContextReader {
    previous<State>(kind: string): { readonly state: Readonly<State> } | undefined
  }

  type ConversationLocationDataScope = 'turn' | 'step'

  interface ConversationLocationData {
    readonly kind: ConversationLocationDataScope
    readonly turn: number
    readonly step?: number
    readonly key: string
    readonly value: unknown
  }

  export interface ConversationNodeDefinitionInput<State> {
    readonly kind: string
    readonly target?: string
    readonly match: Readonly<Record<string, (event: SessionEventLike) => { id: string; role: 'start' | 'update' } | null>>
    start(context: ConversationNodeContext<State>, match: ConversationStartMatch, reader: ConversationContextReader): State
    update(context: ConversationNodeContext<State> & { readonly state: State }, match: ConversationMatch): State
    buildLocationData?(
      context: ConversationNodeContext<State>, scope: ConversationLocationDataScope, previous: ConversationLocationData | null,
    ): ConversationLocationData | null
    buildViewNode?(context: ConversationNodeContext<State>): ConversationViewNode | null
  }

  export interface UiConversation {
    readonly events: {
      register<State>(definition: ConversationNodeDefinitionInput<State>): () => void
    }
  }
}
