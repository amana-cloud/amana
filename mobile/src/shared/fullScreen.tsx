import { createContext, type ReactNode, useContext, useEffect, useId, useMemo } from 'react';

/**
 * A page that takes the whole screen, as a conversation does in Discord: the app's bar and its
 * tabs step aside while it is shown. Only the page in front asks: an app kept open behind another
 * tab, or a server behind another in Timu's column, does not.
 */

type Asking = { shown: boolean; ask: (id: string, on: boolean) => void };

const Context = createContext<Asking>({ shown: true, ask: () => undefined });

/** What is laid inside: in front when `shown` and its own container is. */
export function Shown({ shown, children }: { shown: boolean; children: ReactNode }) {
  const outer = useContext(Context);
  const value = useMemo(() => ({ shown: outer.shown && shown, ask: outer.ask }), [outer, shown]);
  return <Context.Provider value={value}>{children}</Context.Provider>;
}

/** Where the asking is heard: the app's frame, which hides its bars while any page asks. */
export function FullScreenRoot({ ask, children }: { ask: (id: string, on: boolean) => void; children: ReactNode }) {
  const value = useMemo(() => ({ shown: true, ask }), [ask]);
  return <Context.Provider value={value}>{children}</Context.Provider>;
}

/** Takes the whole screen while `on`, and while this page is in front. */
export function useFullScreen(on: boolean) {
  const { shown, ask } = useContext(Context);
  const id = useId();
  const asking = on && shown;
  useEffect(() => {
    ask(id, asking);
    return () => ask(id, false);
  }, [ask, id, asking]);
}
