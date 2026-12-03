import { MessagesSquare } from 'lucide-react';
import { useEffect, useState } from 'react';
import type { AppId } from '../apps';
import { AppSwitcher } from '../components/AppSwitcher';
import { Wordmark } from '../components/Logo';
import { useI18n } from '../i18n';
import type { MailSource } from '../mail/source';

interface Props {
  source: MailSource;
  onSwitch: (app: AppId) => void;
  onOpenAdmin: () => void;
}

export default function TimuApp({ source, onSwitch, onOpenAdmin }: Props) {
  const { t } = useI18n();
  const [rows, setRows] = useState<{ id: string; label: string }[] | 'error' | null>(null);
  useEffect(() => {
    let current = true;
    async function load() {
      const conversations = (await source.timuConversations?.()) ?? [];
      const people = conversations.some((c) => !c.name) ? await source.personal.settings() : null;
      const names = new Map(
        people?.colleagues.map((p) => [p.id, [p.firstName, p.lastName].filter(Boolean).join(' ') || p.username]),
      );
      return conversations.map((c) => ({
        id: c.id,
        label:
          c.name ??
          c.members
            .filter((id) => id !== people?.id)
            .map((id) => names.get(id) ?? id)
            .join(', '),
      }));
    }
    load().then(
      (items) => current && setRows(items),
      () => current && setRows('error'),
    );
    return () => {
      current = false;
    };
  }, [source]);

  return (
    <div className="bg-canvas text-fg flex h-dvh flex-col">
      <header className="bg-sidebar text-sidebar-fg-active flex items-center gap-3 px-4 py-3">
        <AppSwitcher current="timu" onSwitch={onSwitch} loadAccount={source.account} onOpenAdmin={onOpenAdmin} />
        <Wordmark />
      </header>
      <main className="mx-auto w-full max-w-3xl overflow-auto px-6 py-8">
        <h1 className="mb-6 flex items-center gap-3 text-2xl font-semibold">
          <MessagesSquare aria-hidden="true" />
          Timu
        </h1>
        {rows === null || rows === 'error' || rows.length === 0 ? (
          <p role="status" className="text-fg-muted">
            {rows === null ? t.loadingList : rows === 'error' ? t.timuUnavailable : t.timuEmpty}
          </p>
        ) : (
          <ul className="divide-line divide-y">
            {rows.map((row) => (
              <li className="py-3" key={row.id}>
                {row.label}
              </li>
            ))}
          </ul>
        )}
      </main>
    </div>
  );
}
