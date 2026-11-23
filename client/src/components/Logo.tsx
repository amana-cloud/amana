import { cx } from '../cx';

/**
 * The mark: an envelope's flap, closed over a line, which also reads as an "A".
 * Amana means a trust, something held in safekeeping.
 */
export function Logo({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 32 32" className={cx('size-8 flex-none', className)} aria-hidden="true">
      <rect width="32" height="32" rx="9" className="fill-sidebar-button" />
      <path
        d="M8 22.5 16 9.5l8 13M11.2 17.5h9.6"
        fill="none"
        className="stroke-sidebar-button-fg"
        strokeWidth="2.6"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

/** Mark and name, as shown at the top of the sidebar and on the sign-in page. */
export function Wordmark({ className }: { className?: string }) {
  return (
    <span className={cx('flex items-center gap-2.5 font-semibold text-[19px] tracking-[-0.02em]', className)}>
      <Logo />
      amana
    </span>
  );
}
