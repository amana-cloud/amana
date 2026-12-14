import { type FormEvent, useState } from 'react';
import { useI18n } from '../i18n';
import { type AdminApi, ForbiddenError, type InstanceSettings as Settings } from '../mail/source';
import { useChange, useSettings } from './queries';
import { Alert, Field, INPUT } from './UserDialogs';

/** The longest name, in characters, as the backend takes it. */
const MAX_NAME = 64;

/** An HTTPS address, as the backend takes a logo's; empty is none. */
function sound(logoUrl: string): boolean {
  const address = logoUrl.trim();
  if (!address) {
    return true;
  }
  try {
    const url = new URL(address);
    return url.protocol === 'https:' && url.host !== '';
  } catch {
    return false;
  }
}

/**
 * The instance's settings: its name, what every app calls this server in place of its address
 * (the desktop app's list of servers, for one), and its logo. Empty, the apps show the address.
 */
export function InstanceSettings({ admin }: { admin: AdminApi }) {
  const { t } = useI18n();
  const kept = useSettings(admin);
  const { busy, error, run } = useChange();
  /** What the admin typed, over what was read. */
  const [typed, setTyped] = useState<Partial<Record<keyof Settings, string>>>({});
  const [saved, setSaved] = useState(false);

  if (kept.isPending) {
    return (
      <p role="status" className="text-fg-muted p-6">
        {t.adminLoading}
      </p>
    );
  }
  if (kept.isError) {
    return (
      <div className="flex flex-col items-start gap-3 p-6" role="alert">
        <p>{kept.error instanceof ForbiddenError ? t.adminForbidden : t.adminLoadFailed}</p>
        <button type="button" className="btn btn-secondary btn-sm" onClick={() => kept.refetch()}>
          {t.adminRetry}
        </button>
      </div>
    );
  }

  const name = typed.name ?? kept.data.name ?? '';
  const logoUrl = typed.logoUrl ?? kept.data.logoUrl ?? '';
  const nameError = [...name.trim()].length > MAX_NAME ? t.adminInstanceNameTooLong(MAX_NAME) : null;
  const logoError = sound(logoUrl) ? null : t.adminLogoUrlInvalid;
  const type = (field: keyof Settings, value: string) => {
    setTyped((it) => ({ ...it, [field]: value }));
    setSaved(false);
  };

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (nameError || logoError) {
      return;
    }
    let settings: Settings = { name: null, logoUrl: null };
    const save = async () => {
      settings = await admin.saveSettings({ name, logoUrl });
    };
    if (await run(save)) {
      // As the backend kept them, trimmed.
      setTyped({ name: settings.name ?? '', logoUrl: settings.logoUrl ?? '' });
      setSaved(true);
    }
  };

  return (
    <form className="flex max-w-xl flex-col gap-4 p-6 max-lg:p-4" noValidate onSubmit={submit}>
      <Field label={t.adminInstanceName} hint={t.adminInstanceNameHint} error={nameError}>
        {(aria) => (
          <input
            {...aria}
            className={INPUT}
            value={name}
            placeholder={location.host}
            autoComplete="organization"
            data-field="instance-name"
            onChange={(e) => type('name', e.target.value)}
          />
        )}
      </Field>
      <Field label={t.adminLogoUrl} hint={t.adminLogoUrlHint} error={logoError}>
        {(aria) => (
          <input
            {...aria}
            className={INPUT}
            type="url"
            value={logoUrl}
            placeholder="https://"
            autoComplete="off"
            spellCheck={false}
            data-field="logo-url"
            onChange={(e) => type('logoUrl', e.target.value)}
          />
        )}
      </Field>
      {error && <Alert>{error}</Alert>}
      <footer className="flex items-center gap-3">
        <button type="submit" className="btn btn-primary" disabled={busy || !!nameError || !!logoError}>
          {t.saveChanges}
        </button>
        {saved && (
          <span role="status" className="text-fg-muted text-sm">
            {t.adminSaved}
          </span>
        )}
      </footer>
    </form>
  );
}
