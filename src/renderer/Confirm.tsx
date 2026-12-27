import { useState } from 'react'

/** Необратимое действие срабатывает со второго нажатия. */
export function Confirm({ label, sure, onYes }: { label: string; sure: string; onYes(): void }) {
  const [asked, setAsked] = useState(false)
  return <button className="danger" onBlur={() => setAsked(false)} onClick={() => (asked ? onYes() : setAsked(true))}>{asked ? sure : label}</button>
}
