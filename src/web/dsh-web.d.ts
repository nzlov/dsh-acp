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
