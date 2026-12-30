// The last theme used, before first paint, so a dark start never flashes
// white (main.tsx saves it). A file of its own: the CSP allows no inline scripts.
if (localStorage.getItem('theme') === 'red-ledger-dark') {
  document.documentElement.setAttribute('data-theme', 'red-ledger-dark')
}
