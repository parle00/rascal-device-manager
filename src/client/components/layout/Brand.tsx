export function BrandMark({ className = 'h-8 w-8' }: { className?: string }) {
  return (
    <svg viewBox="0 0 32 32" className={className} aria-hidden>
      <rect width="32" height="32" rx="8" className="fill-accent" />
      <path d="M9 20.5a9.9 9.9 0 0 1 14 0M12 23.5a5.6 5.6 0 0 1 8 0" fill="none" stroke="#fff" strokeWidth="2.4" strokeLinecap="round" />
      <circle cx="16" cy="11" r="2.6" fill="#fff" />
    </svg>
  );
}
