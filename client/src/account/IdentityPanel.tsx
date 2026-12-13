import { useMutation, useQuery } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { useI18n } from '../i18n';
import type { PersonalApi } from '../mail/source';
import { ask, type IdentityState, onReady } from './deviceCommands';
import { OTHER_RECOVERY_KEY, STORAGE_ELSEWHERE } from './identity';
import { decodeRecoveryKey, encodeRecoveryKey, newKey } from './secretStorage';

/**
 * The account's encryption identity: made here the first time, its recovery key shown once and
 * confirmed kept before anything is made. Begun with a key already, only that key finishes it.
 */
export function IdentityPanel({ api }: { api: PersonalApi }) {
  const { t } = useI18n();
  const [recoveryKey, setRecoveryKey] = useState<Uint8Array<ArrayBuffer> | null>(null);
  const [kept, setKept] = useState(false);
  const [typed, setTyped] = useState('');
  const [notAKey, setNotAKey] = useState(false);
  const subject = useQuery({ queryKey: ['subject'], queryFn: async () => (await api.settings()).id });
  const identity = useQuery({
    queryKey: ['identity', subject.data],
    enabled: subject.data !== undefined,
    retry: 1,
    queryFn: () => ask<IdentityState>(subject.data as string, { kind: 'identity' }, 15_000),
  });
  const { refetch } = identity;
  const asked = subject.data;
  useEffect(() => (asked === undefined ? undefined : onReady(asked, () => void refetch())), [asked, refetch]);
  const create = useMutation({
    mutationFn: (key: Uint8Array<ArrayBuffer>) =>
      ask<IdentityState>(subject.data as string, { kind: 'createIdentity', recoveryKey: [...key] }, 60_000),
    onSuccess: async () => {
      setRecoveryKey(null);
      setKept(false);
      setTyped('');
      await identity.refetch();
    },
    onError: async (error) => {
      // Another key chosen meanwhile: the one shown here opens nothing, the form asks for that one.
      if (error.message === OTHER_RECOVERY_KEY) {
        setRecoveryKey(null);
        setKept(false);
      }
      await identity.refetch();
    },
  });
  const state = identity.data;
  const unavailable = subject.isError || identity.isError;
  const toFinish = state !== undefined && (!state.published || (state.ours && (!state.stored || !state.signed)));
  const resuming = toFinish && (state.started || state.stored || create.error?.message === OTHER_RECOVERY_KEY);
  return (
    <section
      aria-labelledby="identity-heading"
      className="bg-canvas border-line flex flex-col gap-4 rounded-xl border p-5 sm:p-7"
    >
      <h2 id="identity-heading" className="text-lg font-semibold">
        {t.identityHeading}
      </h2>
      {!unavailable && (subject.isPending || identity.isPending) && <p role="status">{t.identityLoading}</p>}
      {unavailable && <p>{t.identityUnavailable}</p>}
      {state?.published && !state.ours && !state.stored && <p>{t.identityIncomplete}</p>}
      {state?.published && state.stored && !toFinish && (
        <p>
          {t.identityReady} {!state.signed && t.identityNotThisBrowser}
        </p>
      )}
      {toFinish && !resuming && !recoveryKey && (
        <>
          <p>{t.identityNone}</p>
          <button type="button" className="btn btn-primary self-start" onClick={() => setRecoveryKey(newKey())}>
            {t.identityCreate}
          </button>
        </>
      )}
      {toFinish && !resuming && recoveryKey && (
        <form
          className="flex flex-col gap-3"
          onSubmit={(event) => {
            event.preventDefault();
            if (kept) {
              create.mutate(recoveryKey);
            }
          }}
        >
          <p>{t.identityRecoveryKey}</p>
          <code
            data-testid="recovery-key"
            className="bg-canvas-muted rounded-md p-3 font-mono text-sm break-all select-all"
          >
            {encodeRecoveryKey(recoveryKey)}
          </code>
          <label className="flex items-center gap-2">
            <input type="checkbox" checked={kept} onChange={(event) => setKept(event.target.checked)} />
            {t.identityKept}
          </label>
          <button className="btn btn-primary self-start" type="submit" disabled={!kept || create.isPending}>
            {create.isPending ? t.identityCreating : t.identityFinish}
          </button>
          {create.isError && (
            <p role="alert">
              {create.error.message === STORAGE_ELSEWHERE ? t.identityStorageElsewhere : t.identityFailed}
            </p>
          )}
        </form>
      )}
      {resuming && (
        <form
          className="flex flex-col gap-3"
          onSubmit={(event) => {
            event.preventDefault();
            const key = decodeRecoveryKey(typed);
            setNotAKey(key === null);
            if (key) {
              create.mutate(key);
            }
          }}
        >
          <p>{t.identityResume}</p>
          <label className="flex flex-col gap-1">
            {t.identityResumeLabel}
            <input
              className="border-line-emphasis bg-canvas text-fg block h-10 w-full max-w-md rounded-md border px-3 font-mono"
              autoComplete="off"
              spellCheck={false}
              value={typed}
              onChange={(event) => setTyped(event.target.value)}
            />
          </label>
          <button className="btn btn-primary self-start" type="submit" disabled={!typed.trim() || create.isPending}>
            {create.isPending ? t.identityCreating : t.identityFinish}
          </button>
          {notAKey && <p role="alert">{t.identityNotAKey}</p>}
          {/* Another key chosen while this tab showed its own: the request above says what to do. */}
          {!notAKey && create.isError && (create.error.message !== OTHER_RECOVERY_KEY || typed) && (
            <p role="alert">
              {create.error.message === OTHER_RECOVERY_KEY
                ? t.identityOtherKey
                : create.error.message === STORAGE_ELSEWHERE
                  ? t.identityStorageElsewhere
                  : t.identityFailed}
            </p>
          )}
        </form>
      )}
    </section>
  );
}
