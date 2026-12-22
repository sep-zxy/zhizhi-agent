import type { ReactElement } from 'react'

export function BrandMark(): ReactElement {
  return (
    <svg width="30" height="30" viewBox="0 0 128 128" aria-hidden="true">
      <rect width="128" height="128" rx="28" fill="#0f766e" />
      <g fill="none" stroke="#f4faf8" strokeWidth="7" strokeLinecap="round" strokeLinejoin="round">
        <path d="M46 88V47M46 74H66C82 74 88 62 88 47" />
        <circle cx="46" cy="96" r="9" />
        <circle cx="46" cy="36" r="9" />
      </g>
      <path d="M84 47C72 47 65 40 65 28C77 28 84 35 84 47ZM91 39C91 27 98 20 110 20C110 32 103 39 91 39Z" fill="#f4faf8" />
    </svg>
  )
}
