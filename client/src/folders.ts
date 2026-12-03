import { Archive, FileText, Inbox, Lock, type LucideIcon, Send, ShieldAlert, Star, Trash2 } from 'lucide-react';
import type { Conversation, Scope } from './threads';
import type { FolderId, StorageFolder } from './types';

export const FOLDER_ICONS: Record<FolderId, LucideIcon> = {
  inbox: Inbox,
  drafts: FileText,
  sent: Send,
  starred: Star,
  archive: Archive,
  personal: Lock,
  spam: ShieldAlert,
  trash: Trash2,
};

/** Sidebar order. */
export const FOLDERS: FolderId[] = ['inbox', 'drafts', 'sent', 'starred', 'archive', 'personal', 'spam', 'trash'];

/**
 * Where "E" sends conversations: archive them, or bring them back to the inbox
 * from archive, spam or trash. Search results mix folders: archive if any is in the inbox.
 */
export function archiveTarget(scope: Scope, conversations: Conversation[]): StorageFolder {
  if (scope === 'all' || scope === 'anywhere' || scope === 'allExceptSpam' || scope === 'allExceptTrash') {
    return conversations.some((c) => c.messages.some((m) => m.folder === 'inbox')) ? 'archive' : 'inbox';
  }
  return scope === 'archive' || scope === 'personal' || scope === 'spam' || scope === 'trash' ? 'inbox' : 'archive';
}
