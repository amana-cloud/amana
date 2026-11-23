import { CATEGORIES, type Category } from '../categories';
import { cx } from '../cx';
import { useI18n } from '../i18n';

interface Props {
  current: Category;
  unread: Record<Category, number>;
  onChange: (category: Category) => void;
}

export function CategoryTabs({ current, unread, onChange }: Props) {
  const { t, plural } = useI18n();
  return (
    <div className="-mb-[13px] flex gap-1" role="tablist" aria-label={t.categoryNav}>
      {CATEGORIES.map(({ id, icon: Icon }) => {
        const name = t.categories[id];
        const active = id === current;
        const count = unread[id];
        return (
          <button
            key={id}
            type="button"
            role="tab"
            aria-selected={active}
            aria-label={count ? `${name}, ${plural(count, t.unread)}` : name}
            title={name}
            className={cx(
              'flex h-10 items-center gap-2 whitespace-nowrap rounded-t-md border-0 bg-transparent text-sm transition-[background,color] hover:bg-hover hover:text-fg',
              active
                ? 'w-auto flex-1 justify-start px-3 font-semibold text-fg shadow-[inset_0_-2px_0_var(--color-accent-emphasis)] @min-[520px]/messages:flex-none'
                : 'w-11 flex-none justify-center px-2 font-medium text-fg-muted @min-[520px]/messages:w-auto @min-[520px]/messages:px-3',
            )}
            onClick={() => onChange(id)}
          >
            <span className={cx('relative grid flex-none', active && 'text-fg-accent')}>
              <Icon size={17} strokeWidth={1.75} />
              {!active && count > 0 && (
                <span className="border-canvas bg-accent-emphasis absolute -top-[3px] -right-1 box-content size-2 rounded-full border-2" />
              )}
            </span>
            <span
              className={cx('overflow-hidden text-ellipsis', active ? 'inline' : 'hidden @min-[520px]/messages:inline')}
            >
              {name}
            </span>
          </button>
        );
      })}
    </div>
  );
}
