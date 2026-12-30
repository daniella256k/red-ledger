import { useEffect, type RefObject } from 'react'

/** How far in from the panel's edge a swipe may start. Wider than the strip Android's own Back gesture takes. */
const START_ZONE = 110
/** This close to the edge a swipe always means the panel, even over something that scrolls sideways. */
const EDGE = 28
/** Movement before a touch counts as a swipe or a scroll. */
const SLOP = 6
/** A flick this fast (px per ms) opens or closes whatever the distance. */
const FLICK = 0.35

interface Drag {
  id: number
  x: number
  y: number
  width: number
  moving: boolean
  /** The last two places, for the speed at the end. */
  lastX: number
  lastAt: number
  speed: number
}

/** Whether something under the finger would itself scroll sideways this way (code, tables, long math). */
function scrollsSideways(target: Element, root: Element, towardsRight: boolean): boolean {
  for (let item: Element | null = target; item && item !== root; item = item.parentElement) {
    if (item.scrollWidth <= item.clientWidth + 1) continue
    const flow = getComputedStyle(item).overflowX
    if (flow !== 'auto' && flow !== 'scroll') continue
    if (towardsRight ? item.scrollLeft > 1 : item.scrollLeft + item.clientWidth < item.scrollWidth - 1) return true
  }
  return false
}

/**
 * A panel at one side of the screen that follows the finger: in from its
 * edge, and back out again. Scrolling, sliders and selected text win over it.
 */
export function usePanelSwipe({ side, root, panel, backdrop, open, enabled, setOpen }: {
  side: 'left' | 'right'
  root: RefObject<HTMLElement | null>
  panel: RefObject<HTMLElement | null>
  backdrop: RefObject<HTMLElement | null>
  open: boolean
  enabled: boolean
  setOpen: (open: boolean) => void
}): void {
  useEffect(() => {
    const area = root.current
    if (!area || !enabled) return
    let drag: Drag | null = null
    // Distances below count towards the panel's edge: positive closes it, negative opens it.
    const outward = side === 'right' ? 1 : -1

    const show = (shift: number, width: number) => {
      if (!panel.current || !backdrop.current) return
      panel.current.style.cssText = `transition: none; visibility: visible; transform: translateX(${shift * outward}px)`
      backdrop.current.style.cssText = `transition: none; opacity: ${1 - shift / width}`
    }
    // Without these the panel glides to where its class puts it.
    const letGo = () => {
      panel.current?.removeAttribute('style')
      backdrop.current?.removeAttribute('style')
      drag = null
    }

    const start = (event: TouchEvent) => {
      if (drag) letGo()
      const target = event.target
      if (event.touches.length !== 1 || !(target instanceof Element) || !panel.current) return
      const { identifier, clientX, clientY } = event.touches[0]
      if (target.closest('input[type="range"]') || document.querySelector('[data-host-dialog], .model-browser, .modal-open, [aria-modal="true"]')) return
      const fromEdge = side === 'right' ? window.innerWidth - clientX : clientX
      if (!open && fromEdge > START_ZONE) return
      if (window.getSelection()?.isCollapsed === false) return
      // Zoomed in, one finger moves around the page.
      if ((window.visualViewport?.scale ?? 1) > 1.01) return
      const atEdge = !open && fromEdge < EDGE
      const towardsRight = open === (side === 'right')
      if (!atEdge && scrollsSideways(target, area, towardsRight)) return
      drag = {
        id: identifier, x: clientX, y: clientY, width: panel.current.offsetWidth,
        moving: false, lastX: clientX, lastAt: event.timeStamp, speed: 0
      }
    }

    const move = (event: TouchEvent) => {
      if (!drag) return
      const touch = [...event.touches].find((item) => item.identifier === drag?.id)
      if (!touch || event.touches.length !== 1) return letGo()
      const across = (touch.clientX - drag.x) * outward
      if (!drag.moving) {
        const down = Math.abs(touch.clientY - drag.y)
        if (Math.abs(across) < SLOP && down < SLOP) return
        const rightWay = open ? across > 0 : across < 0
        if (!rightWay || Math.abs(across) < down * 1.2 || !event.cancelable) return letGo()
        drag.moving = true
      }
      event.preventDefault()
      const elapsed = event.timeStamp - drag.lastAt
      if (elapsed > 0) drag.speed = (touch.clientX - drag.lastX) * outward / elapsed
      drag.lastX = touch.clientX
      drag.lastAt = event.timeStamp
      const shift = (open ? 0 : drag.width) + across
      show(Math.min(drag.width, Math.max(0, shift)), drag.width)
    }

    const end = (event: TouchEvent) => {
      if (!drag) return
      const { moving, width, x, lastX, lastAt } = drag
      // A finger that stopped before lifting isn't a flick.
      const speed = event.timeStamp - lastAt < 80 ? drag.speed : 0
      if (moving && event.type === 'touchend') {
        event.preventDefault()
        const far = Math.abs(lastX - x) > width * 0.35
        if (open) setOpen(!(speed > FLICK || (far && speed > -FLICK)))
        else setOpen(speed < -FLICK || (far && speed < FLICK))
      }
      letGo()
    }

    area.addEventListener('touchstart', start, { passive: true })
    area.addEventListener('touchmove', move, { passive: false })
    area.addEventListener('touchend', end)
    area.addEventListener('touchcancel', end)
    return () => {
      letGo()
      area.removeEventListener('touchstart', start)
      area.removeEventListener('touchmove', move)
      area.removeEventListener('touchend', end)
      area.removeEventListener('touchcancel', end)
    }
  }, [side, root, panel, backdrop, open, enabled, setOpen])
}
