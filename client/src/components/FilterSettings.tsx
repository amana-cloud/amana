import { ArrowDown, ArrowUp, Pencil, Plus, Trash2, X } from 'lucide-react';
import { type FormEvent, useEffect, useId, useState } from 'react';
import { useI18n } from '../i18n';
import type { FiltersApi } from '../mail/source';
import { filterFromSearch } from '../searchForm';
import type { FilterCondition, FilterRule, Label } from '../types';
import { IconButton } from './IconButton';
import { Modal, ModalHeader } from './Modal';

interface Props {
  query?: string;
  api: FiltersApi;
  /** The labels of the person's own mailbox, which a filter may add. */
  labels: Label[];
}

const FIELD =
  'border-line-emphasis bg-canvas text-fg focus-visible:border-accent-emphasis h-[38px] min-w-0 rounded-md border px-3';
const MOVES = ['archive', 'spam', 'trash'] as const;

const newRule = (): FilterRule => ({
  id: crypto.randomUUID(),
  conditions: [{ field: 'from', value: '' }],
  match: 'all',
  markRead: false,
  star: false,
  label: null,
  moveTo: null,
  stop: false,
});

/** The person's filters, in order: each change is saved at once, and put back if the server refuses it. */
export function FilterSettings({ api, labels, query }: Props) {
  const { t } = useI18n();
  const [rules, setRules] = useState<FilterRule[] | 'loading' | 'failed'>('loading');
  const [error, setError] = useState(false);
  const [seed] = useState(() => {
    if (query === undefined) {
      return null;
    }
    const rule = newRule();
    const { conditions, match, partial } = filterFromSearch(query);
    return { rule: { ...rule, match, conditions: conditions.length ? conditions : rule.conditions }, partial };
  });
  const [editing, setEditing] = useState<FilterRule | null>(seed?.rule ?? null);

  useEffect(() => {
    let current = true;
    api.list().then(
      (list) => current && setRules(list),
      (failure) => {
        console.error(failure);
        if (current) {
          setRules('failed');
        }
      },
    );
    return () => {
      current = false;
    };
  }, [api]);

  if (rules === 'loading') {
    return null;
  }
  if (rules === 'failed') {
    return <p className="text-fg-danger m-0 text-sm">{t.filtersLoadFailed}</p>;
  }

  const save = (next: FilterRule[]) => {
    const before = rules;
    setRules(next);
    setError(false);
    api.save(next).catch((failure) => {
      console.error(failure);
      setRules(before);
      setError(true);
    });
  };
  const move = (i: number, step: -1 | 1) => {
    const next = [...rules];
    [next[i], next[i + step]] = [next[i + step], next[i]];
    save(next);
  };

  return (
    <div className="flex flex-col gap-3">
      {rules.length === 0 ? (
        <p className="text-fg-muted m-0 text-sm">{t.filtersNone}</p>
      ) : (
        <ol aria-label={t.sectionFilters} className="m-0 flex list-none flex-col gap-2 p-0">
          {rules.map((rule, i) => (
            <li key={rule.id} className="border-line flex items-center gap-1 rounded-md border py-1 pr-1 pl-3">
              <span className="flex-1 text-sm">{summary(rule, labels, t)}</span>
              <IconButton icon={ArrowUp} label={t.moveFilterUp} disabled={i === 0} onClick={() => move(i, -1)} />
              <IconButton
                icon={ArrowDown}
                label={t.moveFilterDown}
                disabled={i === rules.length - 1}
                onClick={() => move(i, 1)}
              />
              <IconButton icon={Pencil} label={t.editFilter} onClick={() => setEditing(rule)} />
              <IconButton
                icon={Trash2}
                label={t.deleteFilter}
                onClick={() => save(rules.filter((r) => r.id !== rule.id))}
              />
            </li>
          ))}
        </ol>
      )}
      {error && (
        <p role="alert" className="text-fg-danger m-0 text-sm">
          {t.filtersFailed}
        </p>
      )}
      <button type="button" className="btn btn-secondary btn-sm self-start" onClick={() => setEditing(newRule())}>
        <Plus size={14} />
        {t.newFilter}
      </button>
      {editing && (
        <FilterDialog
          partial={seed?.rule.id === editing.id && seed.partial}
          initial={editing}
          labels={labels}
          isNew={!rules.some((r) => r.id === editing.id)}
          onSave={(rule) => {
            setEditing(null);
            save(
              rules.some((r) => r.id === rule.id) ? rules.map((r) => (r.id === rule.id ? rule : r)) : [...rules, rule],
            );
          }}
          onClose={() => setEditing(null)}
        />
      )}
    </div>
  );
}

type Messages = ReturnType<typeof useI18n>['t'];

/** "If the sender contains “news@”: mark as read, filed in Archive". */
function summary(rule: FilterRule, labels: Label[], t: Messages): string {
  const when = rule.conditions
    .filter((c) => c.value.trim())
    .map((c) => t.filterSummaryCondition(t.filterFields[c.field], c.value.trim()))
    .join(t.filterSummaryJoin[rule.match]);
  const label = rule.label ? labels.find((l) => l.id === rule.label)?.name : undefined;
  const then = [
    ...(rule.markRead ? [t.filterMarkRead] : []),
    ...(rule.star ? [t.filterStar] : []),
    ...(label ? [t.filterSummaryLabel(label)] : []),
    ...(rule.moveTo ? [t.filterSummaryMove(t.folders[rule.moveTo])] : []),
  ]
    .map((part, i) => (i === 0 ? part : part.charAt(0).toLowerCase() + part.slice(1)))
    .join(', ');
  return t.filterSummary(when, then);
}

function FilterDialog({
  partial,
  initial,
  labels,
  isNew,
  onSave,
  onClose,
}: {
  partial: boolean;
  initial: FilterRule;
  labels: Label[];
  isNew: boolean;
  onSave: (rule: FilterRule) => void;
  onClose: () => void;
}) {
  const { t } = useI18n();
  const errorId = useId();
  const [rule, setRule] = useState(initial);
  const [problem, setProblem] = useState<string | null>(null);
  const heading = isNew ? t.newFilter : t.editFilter;
  const set = <K extends keyof FilterRule>(key: K, value: FilterRule[K]) => {
    setRule((r) => ({ ...r, [key]: value }));
    setProblem(null);
  };
  const setCondition = (i: number, patch: Partial<FilterCondition>) =>
    set(
      'conditions',
      rule.conditions.map((c, j) => (j === i ? { ...c, ...patch } : c)),
    );

  const submit = (e: FormEvent) => {
    e.preventDefault();
    const conditions = rule.conditions.filter((c) => c.value.trim());
    if (conditions.length === 0) {
      return setProblem(t.filterNeedsCondition);
    }
    if (!rule.markRead && !rule.star && !rule.label && !rule.moveTo) {
      return setProblem(t.filterNeedsAction);
    }
    onSave({ ...rule, conditions: conditions.map((c) => ({ ...c, value: c.value.trim() })) });
  };

  return (
    <Modal label={heading} onClose={onClose}>
      <ModalHeader title={heading} onClose={onClose} />
      <form className="flex min-h-0 flex-col gap-5 overflow-y-auto px-6 pb-6" onSubmit={submit} noValidate>
        {partial && <p className="text-fg-muted text-sm">{t.partialFilter}</p>}
        <fieldset className="m-0 flex flex-col gap-2 border-0 p-0">
          <legend className="mb-2 p-0 font-medium">{t.filterWhen}</legend>
          {rule.conditions.length > 1 && (
            <select
              className={`${FIELD} self-start`}
              aria-label={t.filterMatchLabel}
              value={rule.match}
              onChange={(e) => set('match', e.target.value as FilterRule['match'])}
            >
              {(['all', 'any'] as const).map((m) => (
                <option key={m} value={m}>
                  {t.filterMatch[m]}
                </option>
              ))}
            </select>
          )}
          {rule.conditions.map((condition, i) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: conditions are the list's positions, edited in place.
            <div key={i} className="flex min-w-0 items-center gap-2 max-sm:flex-wrap">
              <select
                className={`${FIELD} w-44 flex-none max-sm:w-full`}
                aria-label={t.filterFieldN(i + 1)}
                value={condition.field}
                onChange={(e) => setCondition(i, { field: e.target.value as FilterCondition['field'] })}
              >
                {(['from', 'to', 'subject'] as const).map((field) => (
                  <option key={field} value={field}>
                    {t.filterFields[field]}
                  </option>
                ))}
              </select>
              <span className="text-fg-muted flex-none text-sm">{t.filterContains}</span>
              <input
                className={`${FIELD} flex-1`}
                aria-label={t.filterValueN(i + 1)}
                value={condition.value}
                maxLength={200}
                data-autofocus={i === 0 ? true : undefined}
                onChange={(e) => setCondition(i, { value: e.target.value })}
              />
              {rule.conditions.length > 1 && (
                <IconButton
                  icon={X}
                  label={t.removeCondition(i + 1)}
                  onClick={() =>
                    set(
                      'conditions',
                      rule.conditions.filter((_, j) => j !== i),
                    )
                  }
                />
              )}
            </div>
          ))}
          <button
            type="button"
            className="text-fg-muted hover:text-fg inline-flex items-center gap-1.5 self-start text-sm"
            onClick={() => set('conditions', [...rule.conditions, { field: 'from', value: '' }])}
          >
            <Plus size={14} />
            {t.addCondition}
          </button>
        </fieldset>

        <fieldset className="m-0 flex flex-col gap-3 border-0 p-0">
          <legend className="mb-2 p-0 font-medium">{t.filterThen}</legend>
          <label className="flex items-center gap-2 text-sm">
            <input type="checkbox" checked={rule.markRead} onChange={(e) => set('markRead', e.target.checked)} />
            {t.filterMarkRead}
          </label>
          <label className="flex items-center gap-2 text-sm">
            <input type="checkbox" checked={rule.star} onChange={(e) => set('star', e.target.checked)} />
            {t.filterStar}
          </label>
          {labels.length > 0 && (
            <label className="flex items-center gap-3 text-sm">
              <span className="w-36 flex-none">{t.filterLabel}</span>
              <select
                className={`${FIELD} flex-1`}
                value={rule.label ?? ''}
                onChange={(e) => set('label', e.target.value || null)}
              >
                <option value="">{t.filterNoLabel}</option>
                {labels.map((l) => (
                  <option key={l.id} value={l.id}>
                    {l.name}
                  </option>
                ))}
              </select>
            </label>
          )}
          <label className="flex items-center gap-3 text-sm">
            <span className="w-36 flex-none">{t.filterMoveTo}</span>
            <select
              className={`${FIELD} flex-1`}
              value={rule.moveTo ?? ''}
              onChange={(e) => set('moveTo', (e.target.value || null) as FilterRule['moveTo'])}
            >
              <option value="">{t.filterStayInInbox}</option>
              {MOVES.map((folder) => (
                <option key={folder} value={folder}>
                  {t.folders[folder]}
                </option>
              ))}
            </select>
          </label>
          <label className="flex items-center gap-2 text-sm">
            <input type="checkbox" checked={rule.stop} onChange={(e) => set('stop', e.target.checked)} />
            {t.filterStop}
          </label>
        </fieldset>

        {problem && (
          <p id={errorId} role="alert" className="text-fg-danger m-0 text-sm">
            {problem}
          </p>
        )}
        <footer className="flex justify-end gap-2">
          <button type="button" className="btn btn-secondary" onClick={onClose}>
            {t.cancel}
          </button>
          <button type="submit" className="btn btn-primary">
            {isNew ? t.create : t.saveChanges}
          </button>
        </footer>
      </form>
    </Modal>
  );
}
