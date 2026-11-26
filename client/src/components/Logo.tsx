import { cx } from '../cx';

export function Logo({ className }: { className?: string }) {
  return <img src={`${import.meta.env.BASE_URL}amana.svg`} className={cx('size-8 flex-none', className)} alt="" />;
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
