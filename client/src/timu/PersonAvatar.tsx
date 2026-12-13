import { useQuery } from '@tanstack/react-query';
import { Avatar } from '../components/Avatar';
import { useOwnProfile } from '../components/Profile';
import { useI18n } from '../i18n';
import type { Contact } from '../types';
import { usePresence } from './presence';

export type TimuContact = Contact & {
  /** Whose photo it is, when they have one. */
  photoSubject?: string;
  /** Who they are, for their presence. */
  subject?: string;
};

/** A person's picture, with a dot saying whether they are around when `presence` asks for it. */
export function PersonAvatar({ contact, size, presence }: { contact: TimuContact; size?: number; presence?: boolean }) {
  const { t } = useI18n();
  const around = usePresence(presence ? contact.subject : undefined);
  const personal = useOwnProfile()?.api;
  const subject = contact.photoSubject;
  const photo = useQuery({
    queryKey: ['profile', subject],
    enabled: !!subject && !!personal,
    queryFn: () => personal?.profile(subject) ?? null,
    staleTime: 60_000,
    refetchInterval: subject ? 60_000 : false,
  });
  const picture = <Avatar contact={subject ? { ...contact, photo: photo.data?.photo } : contact} size={size} />;
  if (!around) {
    return picture;
  }
  return (
    <span className="timu-presence">
      {picture}
      <i
        className={around.active ? 'timu-dot timu-dot-active' : 'timu-dot'}
        role="img"
        aria-label={around.active ? t.timuActive : t.timuAway}
        title={around.active ? t.timuActive : t.timuAway}
      />
    </span>
  );
}
