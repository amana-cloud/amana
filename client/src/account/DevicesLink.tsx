import type { ReactNode } from 'react';
import { navigate } from '../location';

export const DEVICES_PATH = '/account/devices';

export function DevicesLink({
  children,
  className,
  onFollow,
}: {
  children: ReactNode;
  className: string;
  onFollow: () => void;
}) {
  return (
    <a
      className={className}
      href={DEVICES_PATH}
      onClick={(event) => {
        if (event.button || event.ctrlKey || event.shiftKey || event.altKey || event.metaKey) {
          return;
        }
        event.preventDefault();
        onFollow();
        navigate(DEVICES_PATH);
      }}
    >
      {children}
    </a>
  );
}
