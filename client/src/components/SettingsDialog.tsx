import { type CSSProperties, type ReactNode, useEffect, useId, useState } from 'react';
import { cx } from '../cx';
import { LANGUAGES, type Lang, useI18n } from '../i18n';
import type { FiltersApi, PersonalApi, VacationApi } from '../mail/source';
import { type Settings, type Theme, UNDO_SEND, type UndoSend } from '../settings';
import type { Contact, Delegate, Identity, Label, PersonalSettings } from '../types';
import { DelegationEditor } from './DelegationEditor';
import { FilterSettings } from './FilterSettings';
import { Modal, ModalHeader } from './Modal';
import { useOwnProfile } from './Profile';
import { SignatureSettings } from './SignatureSettings';
import { Switch } from './Switch';
import { VacationSettings } from './VacationSettings';

interface Props {
  settings: Settings;
  onChange: (patch: Partial<Settings>) => void;
  /** The person's own mailbox settings, kept by Amana's backend. */
  personal: PersonalApi;
  /** The addresses the person sends from, with their signatures. */
  identities: Identity[];
  onSignature: (identity: Contact, signature: string) => Promise<void>;
  /** Absent when the server sends no automatic replies. */
  vacation?: VacationApi;
  /** Absent in another's mailbox, or when the server runs none. */
  filters?: FiltersApi;
  filterQuery?: string;
  /** The labels a filter may add. */
  labels: Label[];
  onClose: () => void;
}

export function SettingsDialog({
  settings,
  onChange,
  personal,
  identities,
  onSignature,
  vacation,
  filters,
  filterQuery,
  labels,
  onClose,
}: Props) {
  const { t, lang, setLang } = useI18n();
  const own = useOwnProfile();
  const [blocked, setBlocked] = useState(() => 'Notification' in window && Notification.permission === 'denied');
  /** Turned on while the person acts: the browser asks them then, and refuses to ask otherwise. */
  const notify = async (on: boolean, key: 'notifyNewMail' | 'notifyChat' = 'notifyNewMail') => {
    if (on && 'Notification' in window && Notification.permission === 'default') {
      const answer = await Notification.requestPermission();
      setBlocked(answer === 'denied');
      if (answer !== 'granted') {
        return;
      }
    }
    onChange({ [key]: on });
  };
  return (
    <Modal label={t.settings} onClose={onClose}>
      <ModalHeader title={t.settings} onClose={onClose} />
      <div className="flex flex-col gap-7 overflow-y-auto px-6 pt-3 pb-6">
        {own && (
          <button type="button" className="btn btn-secondary self-start" onClick={own.edit}>
            {t.editProfile}
          </button>
        )}
        <Section title={t.sectionAppearance}>
          <ThemeChoice value={settings.theme} onChange={(theme) => onChange({ theme })} />
          <Choice
            legend={t.density}
            value={settings.density}
            options={[
              ['comfortable', t.comfortable],
              ['compact', t.compact],
            ]}
            onChange={(density) => onChange({ density })}
          />
        </Section>
        <Section title={t.sectionReading}>
          <Choice
            legend={t.readingPane}
            value={settings.readingPane}
            options={[
              ['right', t.paneRight],
              ['off', t.paneOff],
            ]}
            onChange={(readingPane) => onChange({ readingPane })}
          />
          <Switch
            label={t.sortTabs}
            hint={t.sortTabsHint}
            checked={settings.categories}
            onChange={(categories) => onChange({ categories })}
          />
          <Switch
            label={t.groupConversations}
            hint={t.groupConversationsHint}
            checked={settings.conversations}
            onChange={(conversations) => onChange({ conversations })}
          />
        </Section>
        <Section title={t.sectionWriting}>
          <Choice
            legend={t.undoSend}
            value={String(settings.undoSend)}
            options={UNDO_SEND.map((n) => [String(n), n ? t.seconds(n) : t.undoSendOff])}
            onChange={(value) => onChange({ undoSend: Number(value) as UndoSend })}
          />
          <Choice
            legend={t.newMessagesFormat}
            value={settings.richText ? 'rich' : 'plain'}
            options={[
              ['plain', t.plainText],
              ['rich', t.formattedText],
            ]}
            onChange={(value) => onChange({ richText: value === 'rich' })}
          />
        </Section>
        <Section title={t.sectionSignature}>
          <p className="text-fg-muted m-0 text-sm">{t.signatureHint}</p>
          <SignatureSettings identities={identities} onSave={onSignature} />
        </Section>
        {filters && (
          <Section title={t.sectionFilters}>
            <p className="text-fg-muted m-0 text-sm">{t.filtersHint}</p>
            <FilterSettings query={filterQuery} api={filters} labels={labels} />
          </Section>
        )}
        {vacation && (
          <Section title={t.sectionVacation}>
            <p className="text-fg-muted m-0 text-sm">{t.vacationHint}</p>
            <VacationSettings api={vacation} />
          </Section>
        )}
        {'Notification' in window && (
          <Section title={t.sectionNotifications}>
            <Switch
              label={t.notifyNewMail}
              hint={t.notifyNewMailHint}
              checked={settings.notifyNewMail && !blocked}
              onChange={(on) => notify(on)}
            />
            <Switch
              label={t.notifyChat}
              hint={t.notifyChatHint}
              checked={settings.notifyChat && !blocked}
              onChange={(on) => notify(on, 'notifyChat')}
            />
            {blocked && <p className="text-fg-danger m-0 text-sm">{t.notificationsDenied}</p>}
          </Section>
        )}
        <Section title={t.sectionGeneral}>
          <Choice
            legend={t.language}
            value={lang}
            options={(Object.keys(LANGUAGES) as Lang[]).map((id) => [id, LANGUAGES[id], id])}
            onChange={setLang}
          />
        </Section>
        <Section title={t.delegation}>
          <p className="text-fg-muted m-0 text-sm">{t.delegationSelfHint}</p>
          <SelfDelegation personal={personal} />
        </Section>
      </div>
    </Modal>
  );
}

interface ChoiceProps<T extends string> {
  legend: string;
  value: T;
  /** [value, label, lang of the label (for language names)] */
  options: [T, string, string?][];
  onChange: (value: T) => void;
}

/** Segmented control built on native radio buttons (arrow keys come for free). */
function Choice<T extends string>({ legend, value, options, onChange }: ChoiceProps<T>) {
  const name = useId();
  return (
    <fieldset className="m-0 flex items-center justify-between gap-4 border-0 p-0 max-sm:flex-col max-sm:items-stretch max-sm:gap-2">
      <legend className="float-left p-0 font-medium">{legend}</legend>
      <div className="border-line bg-canvas-muted ml-auto flex rounded-md border p-0.5 max-sm:ml-0">
        {options.map(([id, label, lang]) => (
          <label
            key={id}
            className={cx(
              'relative grid h-[30px] cursor-pointer place-items-center whitespace-nowrap rounded-sm px-3 text-fg-muted text-sm hover:text-fg max-sm:flex-1 has-[input:focus-visible]:outline-(length:--outline-focus-width) has-[input:focus-visible]:outline-focus has-[input:focus-visible]:outline-offset-(--outline-focus-offset)',
              value === id && 'bg-canvas font-medium text-fg shadow-sm',
            )}
            lang={lang}
          >
            <input
              type="radio"
              className="pointer-events-none absolute opacity-0"
              name={name}
              value={id}
              checked={value === id}
              onChange={() => onChange(id)}
            />
            {label}
          </label>
        ))}
      </div>
    </fieldset>
  );
}

/** The person's own delegates: read when the settings open, saved on each change. */
function SelfDelegation({ personal }: { personal: PersonalApi }) {
  const { t } = useI18n();
  const [state, setState] = useState<PersonalSettings | 'loading' | 'failed'>('loading');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    personal.settings().then(setState, (failure) => {
      console.error(failure);
      setState('failed');
    });
  }, [personal]);
  if (state === 'loading') {
    return <p className="text-fg-muted m-0 text-sm">{t.adminLoading}</p>;
  }
  if (state === 'failed') {
    return <p className="text-fg-danger m-0 text-sm">{t.delegationLoadFailed}</p>;
  }
  const change = async (next: Delegate[]) => {
    setBusy(true);
    setError(null);
    try {
      await personal.setDelegates(next);
      setState(await personal.settings());
      return true;
    } catch (failure) {
      console.error(failure);
      setError(t.delegationFailed);
      return false;
    } finally {
      setBusy(false);
    }
  };
  return (
    <DelegationEditor
      colleagues={state.colleagues}
      delegates={state.delegates}
      busy={busy}
      error={error}
      onChange={change}
    />
  );
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section aria-label={title} className="flex flex-col gap-4">
      <h3 className="border-line text-fg-muted border-b pb-2 text-sm font-semibold">{title}</h3>
      {children}
    </section>
  );
}

/** Theme as two small previews of the app, light and dark, on native radio buttons. */
function ThemeChoice({ value, onChange }: { value: Theme; onChange: (theme: Theme) => void }) {
  const { t } = useI18n();
  const name = useId();
  const themes: [Theme, string][] = [
    ['light', t.light],
    ['dark', t.dark],
  ];
  return (
    <fieldset className="m-0 border-0 p-0">
      <legend className="mb-3 p-0 font-medium">{t.theme}</legend>
      <div className="grid grid-cols-2 gap-3">
        {themes.map(([id, label]) => (
          <label
            key={id}
            className="group text-fg-muted has-checked:text-fg flex cursor-pointer flex-col gap-2 text-sm has-checked:font-medium"
          >
            <input
              type="radio"
              className="peer pointer-events-none absolute opacity-0"
              name={name}
              value={id}
              checked={value === id}
              onChange={() => onChange(id)}
            />
            <span
              className="ring-line group-hover:ring-line-emphasis peer-checked:ring-accent-emphasis peer-focus-visible:outline-focus flex h-20 overflow-hidden rounded-lg ring-1 transition-shadow peer-checked:ring-2 peer-focus-visible:outline-2 peer-focus-visible:outline-offset-2"
              style={PREVIEW[id]}
              aria-hidden="true"
            >
              <span className="w-1/4 bg-(--preview-sidebar)" />
              <span className="m-1.5 mr-0 mb-0 flex flex-1 flex-col gap-1.5 rounded-tl-md bg-(--preview-sheet) p-2">
                <span className="h-1.5 w-3/5 rounded-full bg-(--preview-line)" />
                <span className="h-1.5 w-4/5 rounded-full bg-(--preview-line)" />
                <span className="h-1.5 w-2/5 rounded-full bg-(--preview-line)" />
              </span>
            </span>
            {label}
          </label>
        ))}
      </div>
    </fieldset>
  );
}

/** Each preview shows its own theme's colors, whatever the current theme. */
const PREVIEW: Record<Theme, CSSProperties> = {
  light: {
    '--preview-sidebar': 'var(--themePreview-light-sidebar)',
    '--preview-sheet': 'var(--themePreview-light-sheet)',
    '--preview-line': 'var(--themePreview-light-line)',
  } as CSSProperties,
  dark: {
    '--preview-sidebar': 'var(--themePreview-dark-sidebar)',
    '--preview-sheet': 'var(--themePreview-dark-sheet)',
    '--preview-line': 'var(--themePreview-dark-line)',
  } as CSSProperties,
};
