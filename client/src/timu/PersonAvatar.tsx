import { useQuery } from '@tanstack/react-query';
import { Avatar } from '../components/Avatar';
import { useOwnProfile } from '../components/Profile';
import type { Contact } from '../types';

export type TimuContact = Contact & { photoSubject?: string };

export function PersonAvatar({ contact, size }: { contact: TimuContact; size?: number }) {
  const personal = useOwnProfile()?.api;
  const subject = contact.photoSubject;
  const photo = useQuery({
    queryKey: ['profile', subject],
    enabled: !!subject && !!personal,
    queryFn: () => personal?.profile(subject) ?? null,
    staleTime: 60_000,
    refetchInterval: subject ? 60_000 : false,
  });
  return <Avatar contact={subject ? { ...contact, photo: photo.data?.photo } : contact} size={size} />;
}
