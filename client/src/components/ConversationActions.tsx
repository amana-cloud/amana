import { Archive, FolderInput, Inbox, Mail, MailOpen, Plus, ShieldCheck, Tag, Trash2, Undo2 } from 'lucide-react';
import { archiveTarget, FOLDER_ICONS } from '../folders';
import { useI18n } from '../i18n';
import type { Conversation, Scope } from '../threads';
import type { Label, StorageFolder } from '../types';
import { IconButton } from './IconButton';
import { Menu } from './Menu';

/** Folders a conversation can be moved to from the "Move to" menu. */
const MOVE_TARGETS: StorageFolder[] = ['inbox', 'archive', 'personal', 'spam', 'trash'];

export interface ConversationHandlers {
  onMove: (conversations: Conversation[], folder: StorageFolder) => void;
  onTrash: (conversations: Conversation[]) => void;
  onMarkRead: (conversations: Conversation[], read: boolean) => void;
  onToggleLabel: (conversations: Conversation[], labelId: string) => void;
  /** Opens the new label dialog; the label is then applied to these conversations. */
  onCreateLabel: (conversations: Conversation[]) => void;
  /** The mailbox has a Personnel folder: the person's own, not a shared or delegated one. */
  personal: boolean;
}

interface Props extends ConversationHandlers {
  conversations: Conversation[];
  view: Scope;
  labels: Label[];
}

export type Translations = ReturnType<typeof useI18n>['t'];

/** The main move for these conversations: archive, or back to the inbox from elsewhere. */
export function primaryAction(view: Scope, target: StorageFolder, t: Translations) {
  return target === 'archive'
    ? { icon: Archive, label: t.archive }
    : view === 'spam'
      ? { icon: ShieldCheck, label: t.notSpam }
      : view === 'trash'
        ? { icon: Undo2, label: t.restore }
        : { icon: Inbox, label: t.moveToInbox };
}

/** The three most used actions, on a list row while the pointer is over it. */
export function QuickActions({
  conversation,
  view,
  onMove,
  onTrash,
  onMarkRead,
}: Pick<ConversationHandlers, 'onMove' | 'onTrash' | 'onMarkRead'> & { conversation: Conversation; view: Scope }) {
  const { t } = useI18n();
  const target = archiveTarget(view, [conversation]);
  const primary = primaryAction(view, target, t);
  const small = 'size-8';
  return (
    <>
      <IconButton
        icon={primary.icon}
        label={primary.label}
        className={small}
        onClick={() => onMove([conversation], target)}
      />
      <IconButton
        icon={Trash2}
        label={view === 'trash' ? t.deleteForever : t.delete}
        className={small}
        onClick={() => onTrash([conversation])}
      />
      <IconButton
        icon={conversation.unread ? MailOpen : Mail}
        label={conversation.unread ? t.markRead : t.markUnread}
        className={small}
        onClick={() => onMarkRead([conversation], conversation.unread)}
      />
    </>
  );
}

/** Archive, delete, read state, labels and move: shared by the reader and bulk selection. */
export function ConversationActions({
  conversations,
  view,
  labels,
  onMove,
  onTrash,
  onMarkRead,
  onToggleLabel,
  onCreateLabel,
  personal,
}: Props) {
  const { t } = useI18n();
  const anyUnread = conversations.some((c) => c.unread);

  const target = archiveTarget(view, conversations);
  const primary = primaryAction(view, target, t);

  const labelItems = labels.map((label) => {
    const count = conversations.filter((c) => c.labels.includes(label.id)).length;
    return {
      id: label.id,
      label: label.name,
      hue: label.hue,
      checked: count === 0 ? false : count === conversations.length ? true : ('mixed' as const),
      onSelect: () => onToggleLabel(conversations, label.id),
    };
  });
  const labelMenu = [
    ...labelItems,
    { id: 'new', label: t.newLabel, icon: Plus, separator: true, onSelect: () => onCreateLabel(conversations) },
  ];

  const moveItems = MOVE_TARGETS.filter(
    (folder) => folder !== view && folder !== target && (personal || folder !== 'personal'),
  ).map((folder) => ({
    id: folder,
    label: t.folders[folder],
    icon: FOLDER_ICONS[folder],
    onSelect: () => onMove(conversations, folder),
  }));

  return (
    <>
      <IconButton
        icon={primary.icon}
        label={primary.label}
        shortcut="E"
        onClick={() => onMove(conversations, target)}
      />
      <IconButton
        icon={Trash2}
        label={view === 'trash' ? t.deleteForever : t.delete}
        shortcut="#"
        onClick={() => onTrash(conversations)}
      />
      <IconButton
        icon={anyUnread ? MailOpen : Mail}
        label={anyUnread ? t.markRead : t.markUnread}
        shortcut={anyUnread ? 'Shift+I' : 'U'}
        onClick={() => onMarkRead(conversations, anyUnread)}
      />
      <Menu icon={Tag} label={t.labelAs} items={labelMenu} keepOpen />
      <Menu icon={FolderInput} label={t.moveTo} items={moveItems} />
    </>
  );
}
