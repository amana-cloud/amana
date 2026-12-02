import { MOD_KEY } from '../compose';
import { useI18n } from '../i18n';
import { Modal, ModalHeader } from './Modal';

/** Keys (rendered as <kbd>) or search syntax (rendered as code), and what they do. */
type Row = [keys: string[], description: string];

export function ShortcutsDialog({ onClose }: { onClose: () => void }) {
  const { t } = useI18n();

  const groups: { title: string; rows: Row[]; code?: boolean }[] = [
    {
      title: t.navigation,
      rows: [
        [['J', '↓'], t.nextConversation],
        [['K', '↑'], t.previousConversation],
        [['1', '2', '3', '4'], t.switchTab],
        [['/'], t.focusSearch],
        [[MOD_KEY, 'K'], t.commandPalette],
        [['?'], t.shortcuts],
        [[t.escapeKey], t.closeOrClear],
      ],
    },
    {
      title: t.actions,
      rows: [
        [['C'], t.compose],
        [['R'], t.reply],
        [['A'], t.replyAll],
        [['F'], t.forward],
        [['E'], t.archive],
        [['#'], t.delete],
        [['S'], t.star],
        [['U'], t.markUnread],
        [['Shift', 'I'], t.markRead],
        [['X'], t.toggleSelection],
        [['Shift', t.click], t.selectRange],
        [['Z'], t.undoLast],
      ],
    },
    {
      title: t.writing,
      rows: [
        [[MOD_KEY, t.enterKey], t.send],
        [[MOD_KEY, 'S'], t.saveDraft],
        [[MOD_KEY, 'Shift', 'A'], t.attach],
        [[t.escapeKey], t.closeAndSave],
      ],
    },
    {
      title: t.searchOperators,
      code: true,
      rows: [
        [['from:camille'], t.opFrom],
        [['to:hugo'], t.opTo],
        [['subject:devis'], t.opSubject],
        [['has:attachment'], t.opAttachment],
        [['is:unread', 'is:starred'], t.opState],
        [['after:2026-01-01', 'newer:2026/01/01'], t.opAfter],
        [['before:2026-06-30', 'older:2026/06/30'], t.opBefore],
        [['in:archive', 'in:trash', 'in:anywhere'], t.opIn],
        [['-mot', '-from:camille'], t.opNegate],
        [['OR', '{a b}', '(a b)'], t.opGroup],
        [['newer_than:7d', 'older_than:1y'], t.opRelative],
        [['size:500', 'larger:5M', 'smaller:100K'], t.opSize],
        [['cc:', 'bcc:'], t.opCopies],
        [['filename:pdf'], t.opFile],
        [['category:primary', 'category:social', 'category:promotions', 'category:updates'], t.opCategory],
        [['deliveredto:', 'list:'], t.opDelivery],
        [['has:userlabels', 'has:nouserlabels'], t.opUserLabels],
        [['label:travail'], t.opLabel],
        [['"…"'], t.opPhrase],
      ],
    },
  ];

  return (
    <Modal label={t.shortcuts} onClose={onClose} className="w-[min(760px,calc(100vw-32px))]">
      <ModalHeader title={t.shortcuts} onClose={onClose} />
      <div className="grid grid-cols-[repeat(auto-fit,minmax(230px,1fr))] gap-6 overflow-y-auto p-6">
        {groups.map((group) => (
          <section key={group.title}>
            <h3 className="text-fg-muted mb-2 text-xs font-semibold tracking-[0.04em] uppercase">{group.title}</h3>
            <dl className="m-0">
              {group.rows.map(([keys, description]) => (
                <div
                  key={description}
                  className="border-line flex items-center justify-between gap-3 border-b py-1.5 text-sm"
                >
                  <dt className="flex flex-wrap gap-1">
                    {keys.map((key) =>
                      group.code ? (
                        <code
                          key={key}
                          className="border-line bg-canvas-muted rounded-sm border px-1.5 py-px font-[family-name:monospace] text-xs whitespace-nowrap"
                        >
                          {key}
                        </code>
                      ) : (
                        <kbd key={key}>{key}</kbd>
                      ),
                    )}
                  </dt>
                  <dd className="text-fg-muted m-0 text-right">{description}</dd>
                </div>
              ))}
            </dl>
          </section>
        ))}
      </div>
    </Modal>
  );
}
