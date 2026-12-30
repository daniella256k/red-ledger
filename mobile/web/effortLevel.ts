/**
 * The effort slider has no room for its level's name beside it, so the name
 * shows above the slider while it is being moved (see .effort-level in mobile.css).
 */
const SHOWN_MS = 1500
let timer: ReturnType<typeof setTimeout> | undefined

function showLevel(event: Event): void {
  const slider = event.target instanceof Element ? event.target.closest('.effort-compact > input') : null
  const box = slider?.parentElement
  if (!box) return
  clearTimeout(timer)
  box.dataset.sliding = ''
  timer = setTimeout(() => { delete box.dataset.sliding }, SHOWN_MS)
}

for (const type of ['pointerdown', 'pointerup', 'input']) document.addEventListener(type, showLevel, true)
