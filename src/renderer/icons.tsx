import type { ReactNode } from 'react'

const Svg = ({ children, size = 16 }: { children: ReactNode; size?: number }) => (
  <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">{children}</svg>
)
export const Repeat = () => <Svg><path d="M13.4 8a5.4 5.4 0 1 1-1.6-3.8l1.7 1.6M13.5 2.7v3.1h-3.1" /></Svg>
export const Gear = () => <Svg><path d="M2.5 4.5h5M11.5 4.5h2M2.5 11.5h2M8.5 11.5h5" /><circle cx="9.5" cy="4.5" r="1.9" /><circle cx="6.5" cy="11.5" r="1.9" /></Svg>
export const Close = () => <Svg><path d="m3.8 3.8 8.4 8.4m0-8.4-8.4 8.4" /></Svg>
export const Search = () => <Svg><circle cx="7" cy="7" r="4.5" /><path d="m10.4 10.4 3.1 3.1" /></Svg>
export const Check = () => <Svg><path d="m3.2 8.4 3.2 3.2 6.4-7" /></Svg>
export const Next = () => <Svg size={12}><path d="m6 3 5 5-5 5" /></Svg>
export const Past = () => <Svg><path d="M2.6 8a5.4 5.4 0 1 0 1.6-3.8L2.5 5.8M2.5 2.7v3.1h3.1M8 5v3.2l2.2 1.3" /></Svg>
