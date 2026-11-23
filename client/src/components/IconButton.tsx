import type { LucideIcon } from 'lucide-react';
import type { ComponentProps } from 'react';
import { cx } from '../cx';

interface Props extends ComponentProps<'button'> {
  icon: LucideIcon;
  label: string;
  shortcut?: string;
  filled?: boolean;
}

export function IconButton({ icon: Icon, label, shortcut, filled, className, ...rest }: Props) {
  return (
    <button
      type="button"
      className={cx('icon-btn', className)}
      aria-label={label}
      title={shortcut ? `${label} (${shortcut})` : label}
      {...rest}
    >
      <Icon size={18} strokeWidth={1.75} fill={filled ? 'currentColor' : 'none'} />
    </button>
  );
}
