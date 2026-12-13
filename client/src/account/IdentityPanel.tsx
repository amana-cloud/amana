import { useMutation, useQuery } from '@tanstack/react-query';
import { type ReactNode, useState } from 'react';
import { useI18n } from '../i18n';
import type { PersonalApi } from '../mail/source';
import { ask, type Command, type IdentityState } from './deviceCommands';
import { NOT_STORED, OTHER_RECOVERY_KEY, STORAGE_ELSEWHERE } from './identity';
import { decodeRecoveryKey, encodeRecoveryKey, newKey } from './secretStorage';

type Key = Uint8Array<ArrayBuffer>;

/** The account's identity, as the tab that keeps the device has it. */
export function useIdentity(api: PersonalApi) {
  const subject = useQuery({ queryKey: ['subject'], queryFn: async () => (await api.settings()).id });
  const identity = useQuery({
    queryKey: ['identity', subject.data],
    enabled: subject.data !== undefined,
    retry: 1,
    queryFn: () => ask<IdentityState>(subject.data as string, { kind: 'identity' }, 15_000),
  });
  return { subject, identity };
}

const INPUT = 'border-line-emphasis bg-canvas text-fg block h-10 w-full max-w-md rounded-md border px-3';

/**
 * The account's encryption identity: made here the first time, its recovery key shown once and
 * confirmed kept before anything is made; begun with a key already, only that key finishes it.
 * A browser it does not sign yet is verified here, with the recovery key, or by a new identity in
 * its place, with the password.
 */
export function IdentityPanel({ api }: { api: PersonalApi }) {
  const { t } = useI18n();
  const { subject, identity } = useIdentity(api);
  const [resetting, setResetting] = useState(false);
  // Which form asked: each shows what came of its own request only.
  const [asking, setAsking] = useState<'create' | 'resume' | 'recover' | 'reset' | null>(null);
  const command = useMutation({
    mutationFn: (command: Command) => ask<IdentityState>(subject.data as string, command, 60_000),
    onSuccess: () => setResetting(false),
    onSettled: () => identity.refetch(),
  });
  const failure = (error: Error | null) =>
    error &&
    ({
      [OTHER_RECOVERY_KEY]: t.identityOtherKey,
      [STORAGE_ELSEWHERE]: t.identityStorageElsewhere,
      [NOT_STORED]: t.identityIncomplete,
      'password-needed': t.identityPasswordWrong,
      'password-wrong': t.identityPasswordWrong,
      'password-unavailable': t.identityPasswordUnavailable,
      'too-many': t.identityTooMany,
    }[error.message] ??
      t.identityFailed);
  const state = identity.data;
  const unavailable = subject.isError || identity.isError;
  const toFinish = state !== undefined && (!state.published || (state.ours && (!state.stored || !state.signed)));
  const chosen = toFinish && (state.started || state.stored || command.error?.message === OTHER_RECOVERY_KEY);
  const toVerify = state?.published && !state.ours && !state.signed;
  const errorOf = (form: typeof asking) => (asking === form ? failure(command.error) : null);
  // The way out without the recovery key: a new identity, with the password.
  const reset = (
    <>
      {!resetting && (
        <button
          type="button"
          className="btn self-start"
          onClick={() => {
            command.reset();
            setResetting(true);
          }}
        >
          {t.resetStart}
        </button>
      )}
      {resetting && (
        <Reset
          pending={command.isPending}
          error={errorOf('reset')}
          onCancel={() => {
            command.reset();
            setResetting(false);
          }}
          onReset={(key, password) => {
            setAsking('reset');
            command.mutate({ kind: 'resetIdentity', recoveryKey: [...key], password });
          }}
        />
      )}
    </>
  );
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
      {state?.published && !toFinish && !toVerify && <p>{t.identityReady}</p>}
      {toFinish && !chosen && (
        <NewKey
          intro={t.identityNone}
          start={t.identityCreate}
          submit={command.isPending ? t.identityCreating : t.identityFinish}
          pending={command.isPending}
          error={errorOf('create')}
          onKey={(key) => {
            setAsking('create');
            command.mutate({ kind: 'createIdentity', recoveryKey: [...key] });
          }}
        />
      )}
      {toFinish && chosen && !resetting && (
        <TypedKey
          intro={t.identityResume}
          submit={command.isPending ? t.identityCreating : t.identityFinish}
          pending={command.isPending}
          error={errorOf('resume')}
          onKey={(key) => {
            setAsking('resume');
            command.mutate({ kind: 'createIdentity', recoveryKey: [...key] });
          }}
        />
      )}
      {/* A reset interrupted, or the key lost: it is done again whole. */}
      {toFinish && chosen && state.published && reset}
      {toVerify && (
        <section
          aria-labelledby="verify-heading"
          className="border-line-emphasis bg-canvas-muted flex flex-col gap-4 rounded-lg border p-4"
        >
          <h3 id="verify-heading" className="font-semibold">
            {t.verifyHeading}
          </h3>
          <p>{t.verifyExplained}</p>
          {state.stored && !resetting && (
            <TypedKey
              intro={t.verifyWithKey}
              submit={command.isPending ? t.verifying : t.verifySubmit}
              pending={command.isPending}
              error={errorOf('recover')}
              onKey={(key) => {
                setAsking('recover');
                command.mutate({ kind: 'recoverIdentity', recoveryKey: [...key] });
              }}
            />
          )}
          {!state.stored && !resetting && <p>{t.identityIncomplete}</p>}
          {reset}
        </section>
      )}
    </section>
  );
}

/** A new recovery key, shown once: what it is for, then nothing done before it is said kept. */
function NewKey({
  intro,
  start,
  submit,
  pending,
  error,
  onKey,
  children,
}: {
  intro: ReactNode;
  start: string;
  submit: string;
  pending: boolean;
  error: string | null;
  onKey: (key: Key) => void;
  children?: ReactNode;
}) {
  const { t } = useI18n();
  const [key, setKey] = useState<Key | null>(null);
  const [kept, setKept] = useState(false);
  if (!key) {
    return (
      <>
        <p>{intro}</p>
        <button type="button" className="btn btn-primary self-start" onClick={() => setKey(newKey())}>
          {start}
        </button>
      </>
    );
  }
  return (
    <form
      className="flex flex-col gap-3"
      onSubmit={(event) => {
        event.preventDefault();
        if (kept) {
          onKey(key);
        }
      }}
    >
      <p>{t.identityRecoveryKey}</p>
      <code
        data-testid="recovery-key"
        className="bg-canvas-muted rounded-md p-3 font-mono text-sm break-all select-all"
      >
        {encodeRecoveryKey(key)}
      </code>
      <label className="flex items-center gap-2">
        <input type="checkbox" checked={kept} onChange={(event) => setKept(event.target.checked)} />
        {t.identityKept}
      </label>
      {children}
      <button className="btn btn-primary self-start" type="submit" disabled={!kept || pending}>
        {submit}
      </button>
      {error && <p role="alert">{error}</p>}
    </form>
  );
}

/** A recovery key typed in: refused here when it is none. */
function TypedKey({
  intro,
  submit,
  pending,
  error,
  onKey,
}: {
  intro: string;
  submit: string;
  pending: boolean;
  error: string | null;
  onKey: (key: Key) => void;
}) {
  const { t } = useI18n();
  const [typed, setTyped] = useState('');
  const [notAKey, setNotAKey] = useState(false);
  return (
    <form
      className="flex flex-col gap-3"
      onSubmit={(event) => {
        event.preventDefault();
        const key = decodeRecoveryKey(typed);
        setNotAKey(key === null);
        if (key) {
          onKey(key);
        }
      }}
    >
      <p>{intro}</p>
      <label className="flex flex-col gap-1">
        {t.identityResumeLabel}
        <input
          className={`${INPUT} font-mono`}
          autoComplete="off"
          spellCheck={false}
          value={typed}
          onChange={(event) => setTyped(event.target.value)}
        />
      </label>
      <button className="btn btn-primary self-start" type="submit" disabled={!typed.trim() || pending}>
        {submit}
      </button>
      {notAKey ? <p role="alert">{t.identityNotAKey}</p> : error && <p role="alert">{error}</p>}
    </form>
  );
}

/** A new identity in place of the account's: a new recovery key, kept, and the password. */
function Reset({
  pending,
  error,
  onCancel,
  onReset,
}: {
  pending: boolean;
  error: string | null;
  onCancel: () => void;
  onReset: (key: Key, password: string) => void;
}) {
  const { t } = useI18n();
  const [password, setPassword] = useState('');
  return (
    <div className="flex flex-col gap-3">
      <p>{t.resetWarning}</p>
      <NewKey
        intro={t.resetNewKey}
        start={t.resetShowKey}
        submit={pending ? t.resetting : t.resetSubmit}
        pending={pending || !password}
        error={error}
        onKey={(key) => onReset(key, password)}
      >
        <label className="flex flex-col gap-1">
          {t.resetPassword}
          <input
            type="password"
            className={INPUT}
            autoComplete="current-password"
            value={password}
            onChange={(event) => setPassword(event.target.value)}
          />
        </label>
      </NewKey>
      {/* Sent, it goes on in the tab that keeps the device: nothing left to cancel. */}
      <button type="button" className="btn self-start" onClick={onCancel} disabled={pending}>
        {t.cancel}
      </button>
    </div>
  );
}
