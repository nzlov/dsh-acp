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
  import type { ComponentPropsWithRef, ComponentType, RefObject } from 'react'

  export const MenuSurface: ComponentType<ComponentPropsWithRef<'div'>>
  export const IconChevronDownOutlineRegular: ComponentType<{ size?: number; 'aria-hidden'?: boolean }>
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
