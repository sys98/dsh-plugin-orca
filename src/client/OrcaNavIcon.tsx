export function OrcaNavIcon({ size = 18, active = false }: { size?: number; active?: boolean }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor"
      strokeWidth={active ? 2 : 1.6} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M2 14c2-3 5-5 8-5l3-4 2 4c4 1 7 3 7 6 0 3-4 4-8 4-4 0-8-2-9-4l-3 1v-2Z" />
      <path d="M5 15c-1-2-2-3-3-3m15 1h.01" />
    </svg>
  )
}
