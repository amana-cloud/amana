import { useCallback, useEffect, useRef, useState } from 'react';
import App from './App';
import { connectAccount } from './account/connect';
import { runDevice } from './account/registerBrowser';
import { APPS, type AppId, ModulesContext, useOfferedOnly } from './apps';
import { Logo, Wordmark } from './components/Logo';
import { ProfileProvider } from './components/Profile';
import { useI18n } from './i18n';
import { writeSearchQuery } from './location';
import { connectJmap } from './mail/jmap';
import { completeSignIn, readModules, resumeSession, type Session, startSignIn } from './mail/oauth';
import { type AccountSource, AuthError, type Mailbox, type MailSource } from './mail/source';
import type { Contact, Draft } from './types';
import Workspace from './Workspace';

type Problem = 'signInFailed' | 'serverUnreachable' | 'sessionExpired';

type State =
  | { phase: 'signIn'; problem?: Problem }
  | { phase: 'loading' }
  | { phase: 'ready'; source: MailSource; mailbox: Mailbox; key: number; draft?: Draft }
  /** An instance without mail: Timu and the account, no mailbox. */
  | { phase: 'workspace'; source: AccountSource; me: Contact; key: number };

/** Until the instance says which apps it offers, all of them: nothing is moved away. */
const EVERY_APP: readonly AppId[] = APPS.map(({ id }) => id);

/** Signs in, loads the mailbox, then hands over to the app. */
export function Root() {
  const { t, lang } = useI18n();
  const [state, setState] = useState<State>({ phase: 'loading' });
  const [modules, setModules] = useState<readonly AppId[]>(EVERY_APP);
  useOfferedOnly(state.phase === 'ready' || state.phase === 'workspace' ? modules : EVERY_APP);

  const open = useCallback(
    async (connect: () => Promise<MailSource>, signedIn: boolean, offered?: readonly AppId[]) => {
      setState({ phase: 'loading' });
      try {
        const source = await connect();
        const mailbox = await source.load();
        // For as long as the tab lives, in the tab that leads.
        void runDevice(source.personal, t.webBrowser, signedIn).catch((error) =>
          console.warn('Device registration unavailable', error),
        );
        if (offered) {
          setModules(offered);
        }
        setState({ phase: 'ready', source, mailbox, key: Date.now() });
      } catch (error) {
        console.error(error);
        setState({ phase: 'signIn', problem: error instanceof AuthError ? 'signInFailed' : 'serverUnreachable' });
      }
    },
    [t.webBrowser],
  );

  /** The mail when the instance offers it, else the apps it does offer, without a mailbox. */
  const openSession = useCallback(
    async (session: Session, signedIn: boolean) => {
      setState({ phase: 'loading' });
      try {
        const offered = await readModules();
        if (offered.includes('mail')) {
          return open(() => connectJmap(session), signedIn, offered);
        }
        const { source, me } = await connectAccount(session);
        void runDevice(source.personal, t.webBrowser, signedIn).catch((error) =>
          console.warn('Device registration unavailable', error),
        );
        setModules(offered);
        setState({ phase: 'workspace', source, me, key: Date.now() });
      } catch (error) {
        console.error(error);
        setState({ phase: 'signIn', problem: error instanceof AuthError ? 'signInFailed' : 'serverUnreachable' });
      }
    },
    [open, t.webBrowser],
  );

  // Back from the sign-in page, or a session kept from last time. Once, even under StrictMode.
  const started = useRef(false);
  useEffect(() => {
    if (started.current) {
      return;
    }
    started.current = true;
    (async () => {
      try {
        const authenticated = await completeSignIn();
        const session = authenticated ?? (await resumeSession());
        if (session) {
          openSession(session, !!authenticated);
        } else {
          setState({ phase: 'signIn' });
        }
      } catch (error) {
        console.error(error);
        setState({ phase: 'signIn', problem: error instanceof AuthError ? 'signInFailed' : 'serverUnreachable' });
      }
    })();
  }, [openSession]);

  const signOut = useCallback(
    (expired = false) => {
      // Expired: the provider's session is gone or about to; only an explicit sign-out ends it.
      if (state.phase === 'ready' || state.phase === 'workspace') {
        state.source.signOut?.({ endSession: !expired });
      }
      setState({ phase: 'signIn', problem: expired ? 'sessionExpired' : undefined });
    },
    [state],
  );

  /** Opens another of the person's mailboxes; on failure, the one open stays. */
  const openAccount = useCallback(
    async (id: string, draft?: Draft) => {
      if (state.phase !== 'ready') {
        return;
      }
      const previous = state;
      setState({ phase: 'loading' });
      try {
        const source = await previous.source.openAccount(id);
        const mailbox = await source.load();
        writeSearchQuery('', true);
        setState({ phase: 'ready', source, mailbox, key: Date.now(), draft });
      } catch (error) {
        console.error(error);
        if (error instanceof AuthError) {
          return signOut(true);
        }
        setState(previous);
      }
    },
    [state, signOut],
  );

  if (state.phase === 'ready') {
    return (
      <ModulesContext.Provider value={modules}>
        <ProfileProvider api={state.source.personal} key={`${state.mailbox.accountId}:${state.key}`}>
          <App
            source={state.source}
            initial={state.mailbox}
            onOpenAccount={openAccount}
            initialDraft={state.draft}
            onSignOut={signOut}
          />
        </ProfileProvider>
      </ModulesContext.Provider>
    );
  }
  if (state.phase === 'workspace') {
    return (
      <ModulesContext.Provider value={modules}>
        <ProfileProvider api={state.source.personal} key={state.key}>
          <Workspace source={state.source} me={state.me} onSignOut={() => signOut()} />
        </ProfileProvider>
      </ModulesContext.Provider>
    );
  }
  if (state.phase === 'loading') {
    // The sidebar's green: no flash between this screen and the app.
    return (
      <div className="bg-sidebar text-sidebar-fg grid min-h-dvh place-items-center">
        <div className="flex flex-col items-center gap-4">
          <Logo className="size-12 motion-safe:animate-pulse" />
          <p role="status">{t.loadingMailbox}</p>
        </div>
      </div>
    );
  }
  return (
    <div className="bg-canvas grid min-h-dvh grid-cols-[minmax(0,5fr)_minmax(0,6fr)] max-lg:grid-cols-1 max-lg:grid-rows-[auto_1fr]">
      <section className="bg-sidebar text-sidebar-fg-active relative flex flex-col justify-between gap-16 overflow-hidden p-10 max-lg:gap-8 max-lg:p-6">
        {/* The mark, large and faint, bleeding off the corner. */}
        <svg
          viewBox="0 0 40 40"
          className="stroke-sidebar-line pointer-events-none absolute top-1/2 -right-[38%] w-[95%] max-w-[640px] -translate-y-1/2 max-lg:hidden"
          fill="none"
          strokeWidth="1.4"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          {/* public/amana.svg, without its tile. */}
          <path d="M9 26.5 20 10l11 16.5M9 26.5v2A1.5 1.5 0 0 0 10.5 30h19a1.5 1.5 0 0 0 1.5-1.5v-2M13 20.5l7 5 7-5" />
        </svg>
        <Wordmark />
        <div className="relative max-w-[26rem]">
          <p className="text-[2.5rem] leading-[1.1] font-semibold tracking-[-0.03em] text-balance max-lg:text-2xl">
            {t.signInTagline}
          </p>
          <p className="text-sidebar-fg mt-4 text-lg text-pretty max-lg:text-base">{t.signInPitch}</p>
        </div>
      </section>

      <section className="flex items-center justify-center p-10 max-lg:items-start max-lg:p-6">
        <div className="flex w-full max-w-sm flex-col gap-4">
          <h1 className="text-2xl font-semibold tracking-[-0.02em]">{t.signInTitle}</h1>
          <p className="text-fg-muted -mt-2">{t.signInHint}</p>

          {state.problem && (
            <p className="bg-danger-muted text-fg-danger rounded-md px-3 py-2 text-sm" role="alert">
              {t[state.problem]}
            </p>
          )}

          <button
            type="button"
            className="btn btn-primary mt-2 h-11 text-lg"
            onClick={() =>
              startSignIn(lang).catch((error) => {
                console.error(error);
                setState({ phase: 'signIn', problem: 'serverUnreachable' });
              })
            }
          >
            {t.signIn}
          </button>
        </div>
      </section>
    </div>
  );
}
