const contextRow = '[data-chat-flow-kind="context"]'
const receiptMarker = 'data-dsh-acp-tool-receipt'

function markReceipt(row: Element) {
  const source = row.querySelector('[data-context-source]')?.textContent
  row.toggleAttribute(receiptMarker, source === 'acp-tool-results')
}

/** Keep persisted step receipts out of chat without changing the host's context renderer. */
export function hideToolReceipts(root: HTMLElement): () => void {
  root.querySelectorAll(contextRow).forEach(markReceipt)
  const observer = new MutationObserver(changes => {
    for (const change of changes) {
      const target = change.target instanceof Element ? change.target : change.target.parentElement
      const row = target?.closest(contextRow)
      if (row) markReceipt(row)
      for (const added of change.addedNodes) {
        if (!(added instanceof Element)) continue
        if (added.matches(contextRow)) markReceipt(added)
        added.querySelectorAll(contextRow).forEach(markReceipt)
      }
    }
  })
  observer.observe(root, { childList: true, subtree: true, characterData: true })
  return () => {
    observer.disconnect()
    root.querySelectorAll(`[${receiptMarker}]`).forEach(row => row.removeAttribute(receiptMarker))
  }
}
