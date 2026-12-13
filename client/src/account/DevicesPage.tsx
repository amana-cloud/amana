import { QueryClient, QueryClientProvider, useMutation, useQuery } from '@tanstack/react-query';
import { Monitor, ShieldCheck } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { useI18n } from '../i18n';
import type { PersonalApi } from '../mail/source';
import { browserId } from './browserId';
import { IdentityPanel, useIdentity } from './IdentityPanel';
import { ENROLLED } from './registerBrowser';

interface Props {
  api: PersonalApi;
}

export default function DevicesPage(props: Props) {
  const [client] = useState(() => new QueryClient({ defaultOptions: { queries: { retry: 1 } } }));
  return (
    <QueryClientProvider client={client}>
      <Devices {...props} />
    </QueryClientProvider>
  );
}

function Devices({ api }: Props) {
  const { t } = useI18n();
  // Those the account's identity signed: its other devices and contacts trust them.
  const verified = useIdentity(api).identity.data?.verified ?? [];
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    const previous = document.title;
    document.title = `${t.devices} · Amana`;
    heading.current?.focus();
    return () => {
      document.title = previous;
    };
  }, [t.devices]);
  const [name, setName] = useState('');
  const [editing, setEditing] = useState(false);
  const devices = useQuery({
    queryKey: ['devices'],
    queryFn: async () => {
      // Registered by the tab that keeps the device in step (runDevice): this one only reads. The
      // others can still be forgotten when this browser is not known here.
      const id = await api
        .settings()
        .then(({ id: subject }) => browserId(subject))
        .catch((error: unknown) => {
          console.warn('This browser is not identified', error);
          return null;
        });
      return { id, rows: await api.devices() };
    },
  });
  // Read again once the browser is registered, by this tab or another.
  const { refetch } = devices;
  useEffect(() => {
    const again = () => void refetch();
    const changed = (event: StorageEvent) => event.key?.startsWith('amana.device.') && again();
    window.addEventListener(ENROLLED, again);
    window.addEventListener('storage', changed);
    return () => {
      window.removeEventListener(ENROLLED, again);
      window.removeEventListener('storage', changed);
    };
  }, [refetch]);
  const change = useMutation({
    mutationFn: async (action: { forget: string } | { rename: string }) => {
      if ('forget' in action) {
        await api.forgetDevice(action.forget);
      } else {
        await api.registerDevice(action.rename, name.trim());
      }
    },
    onSuccess: async () => {
      setEditing(false);
      await devices.refetch();
    },
  });
  return (
    <main aria-labelledby="devices-heading" className="bg-canvas-muted text-fg min-w-0 flex-1 overflow-y-auto">
      <div className="mx-auto max-w-4xl px-5 py-8 sm:px-8 sm:py-12">
        <h1
          id="devices-heading"
          ref={heading}
          tabIndex={-1}
          className="mb-6 text-3xl font-semibold tracking-tight outline-none"
        >
          {t.devices}
        </h1>
        <div className="bg-canvas border-line flex flex-col gap-5 rounded-xl border p-5 sm:p-7">
          {devices.isPending && <p role="status">{t.loadingList}</p>}
          {(devices.isError || change.isError) && (
            <p role="alert">
              {t.deviceError}{' '}
              <button
                type="button"
                className="underline"
                onClick={() => {
                  change.reset();
                  void devices.refetch();
                }}
              >
                {t.retry}
              </button>
            </p>
          )}
          {devices.data?.rows.length === 0 && <p>{t.noDevices}</p>}
          {devices.data?.rows.map((device) => (
            <div className="flex items-center justify-between gap-3" key={device.id}>
              <span className="flex min-w-0 flex-wrap items-center gap-2 break-all">
                <Monitor size={18} aria-hidden="true" />
                {device.name} {device.id === devices.data?.id && <small>({t.thisBrowser})</small>}
                {verified.includes(device.id) && (
                  <small className="flex items-center gap-1">
                    <ShieldCheck size={14} aria-hidden="true" />
                    {t.deviceVerified}
                  </small>
                )}
              </span>
              {device.id === devices.data?.id && !editing && (
                <button
                  className="btn btn-secondary ml-auto"
                  type="button"
                  onClick={() => {
                    setName(device.name);
                    setEditing(true);
                  }}
                >
                  {t.renameDevice}
                </button>
              )}
              <button
                type="button"
                className="btn btn-secondary"
                disabled={change.isPending}
                aria-label={t.forgetDevice(device.name)}
                onClick={() => change.mutate({ forget: device.id })}
              >
                {t.forget}
              </button>
            </div>
          ))}
          {editing && devices.data?.id && (
            <form
              className="flex flex-col gap-2"
              onSubmit={(event) => {
                event.preventDefault();
                if (devices.data?.id && name.trim()) {
                  change.mutate({ rename: devices.data?.id });
                }
              }}
            >
              <label>
                {t.deviceName}
                <input
                  className="border-line-emphasis bg-canvas text-fg mt-1 block h-10 w-full max-w-sm rounded-md border px-3"
                  required
                  maxLength={80}
                  value={name}
                  onChange={(event) => setName(event.target.value)}
                />
              </label>
              <button className="btn btn-primary self-start" type="submit" disabled={!name.trim() || change.isPending}>
                {t.saveChanges}
              </button>
              <button type="button" className="btn btn-secondary self-start" onClick={() => setEditing(false)}>
                {t.cancel}
              </button>
            </form>
          )}
        </div>
        <div className="mt-6">
          <IdentityPanel api={api} />
        </div>
      </div>
    </main>
  );
}
