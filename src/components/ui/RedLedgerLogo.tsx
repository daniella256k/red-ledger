import { useId } from 'react'

// Red Ledger RL mark, mirrors build/icon.svg (keep the two in sync).
export function RedLedgerLogo({ className }: { className?: string }) {
  const gradientId = `rl-r-grad-${useId()}`
  return (
    <svg
      viewBox="93 93 614 614"
      xmlns="http://www.w3.org/2000/svg"
      className={className}
      aria-hidden="true"
    >
      <defs>
        <linearGradient id={gradientId} gradientUnits="userSpaceOnUse" x1="93" y1="97" x2="707" y2="500">
          <stop offset="0" stopColor="#c3122e" />
          <stop offset="1" stopColor="#db273c" />
        </linearGradient>
      </defs>
      <path
        fill={`url(#${gradientId})`}
        fillRule="evenodd"
        d="M143 93 L577 93 L707 208 L707 400 L579 515 L272 515 L272 707 L143 707 L143 412 L93 405 L93 367 L143 360 L143 323 L93 316 L93 278 L143 271 L143 234 L93 227 L93 189 L143 182 L143 145 L93 138 L93 100 Z M272 208 L529 208 L579 255 L579 353 L529 401 L272 401 Z"
      />
      <path fill="#ef6258" d="M272 401 L401 401 L554 592 L641 592 L707 658 L707 707 L517 707 Z" />
      <path fill="#a01226" d="M272 401 L401 401 L492 515 L363 515 Z" />
    </svg>
  )
}
