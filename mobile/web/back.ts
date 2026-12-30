import { useEffect, useRef } from 'react'

/** What the phone's Back button closes, innermost last. */
const layers: (() => void)[] = []

export function useBackLayer(open: boolean, close: () => void): void {
  const latest = useRef(close)
  useEffect(() => { latest.current = close })
  useEffect(() => {
    if (!open) return
    const layer = () => latest.current()
    layers.push(layer)
    return () => { layers.splice(layers.indexOf(layer), 1) }
  }, [open])
}

/** Red Ledger's own pop-ups (image viewer, storage, export, ...) close on Escape. */
function escapeCloses(): boolean {
  const popup = document.querySelector('.modal-open, [role="dialog"], [aria-modal="true"]')
  if (!popup) return false
  popup.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
  return true
}

/** Called by MainActivity; false lets Android put the app in the background. */
function handleBack(): boolean {
  const layer = layers.at(-1)
  if (layer && document.querySelector('[data-host-dialog]')) {
    layer()
    return true
  }
  if (escapeCloses()) return true
  layer?.()
  return layer !== undefined
}

Object.assign(window, { __rlBack: handleBack })
