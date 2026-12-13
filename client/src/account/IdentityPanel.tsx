import { useMutation, useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { useI18n } from '../i18n';
import type { PersonalApi } from '../mail/source';
import { ask, type IdentityState } from './deviceCommands';
import { encodeRecoveryKey, newKey } from './secretStorage';

/**
 * The account's encryption identity: made here the first time, its recovery key shown once and
 * confirmed kept before anything is made.
 */
export function IdentityPanel({ api }: { api: PersonalApi }) {
  const { t } = useI18n();
  const [recoveryKey, setRecoveryKey] = useState<Uint8Array<ArrayBuffer> | null>(null);
  const [kept, setKept] = useState(false);
  const subject = useQuery({ queryKey: ['subject'], queryFn: async () => (await api.settings()).id });
  const identity = useQuery({
    queryKey: ['identity', subject.data],
    enabled: subject.data !== undefined,
    retry: 1,
    queryFn: () => ask<IdentityState>(subject.data as string, { kind: 'identity' }, 15_000),
  });
  const create = useMutation({
    mutationFn: (key: Uint8Array<ArrayBuffer>) =>
      ask<IdentityState>(subject.data as string, { kind: 'createIdentity', recoveryKey: [...key] }, 60_000),
    onSuccess: async () => {
      setRecoveryKey(null);
      setKept(false);
      await identity.refetch();
    },
  });
  const state = identity.data;
  return (
    <section
      aria-labelledby="identity-heading"
      className="bg-canvas border-line flex flex-col gap-4 rounded-xl border p-5 sm:p-7"
    >
      <h2 id="identity-heading" className="text-lg font-semibold">
        {t.identityHeading}
      </h2>
      {identity.isPending && <p role="status">{t.identityLoading}</p>}
      {identity.isError && <p>{t.identityUnavailable}</p>}
      {state?.published && state.stored && (
        <p>
          {t.identityReady} {!state.ours && t.identityNotThisBrowser}
        </p>
      )}
      {state && (!state.published || (state.ours && !state.stored)) && !recoveryKey && (
        <>
          <p>{t.identityNone}</p>
          <button type="button" className="btn btn-primary self-start" onClick={() => setRecoveryKey(newKey())}>
            {t.identityCreate}
          </button>
        </>
      )}
      {recoveryKey && (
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
          {create.isError && <p role="alert">{t.identityFailed}</p>}
        </form>
      )}
    </section>
  );
}
