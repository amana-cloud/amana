import { Inbox, type LucideIcon, Megaphone, Newspaper, Users } from 'lucide-react';
import type { Email } from './types';

export type Category = 'primary' | 'social' | 'promotions' | 'newsletters';

/** Per-sender overrides chosen by the user, keyed by lowercase address. */
export type SenderRules = Record<string, Category>;

export const CATEGORIES: { id: Category; icon: LucideIcon }[] = [
  { id: 'primary', icon: Inbox },
  { id: 'social', icon: Users },
  { id: 'promotions', icon: Megaphone },
  { id: 'newsletters', icon: Newspaper },
];

const SOCIAL_DOMAINS = [
  'facebookmail.com',
  'linkedin.com',
  'instagram.com',
  'x.com',
  'twitter.com',
  'mastodon.social',
  'reddit.com',
  'pinterest.com',
  'tiktok.com',
  // Demo senders.
  'reseau-pro.exemple',
  'photogram.exemple',
];

const PROMOTIONAL_SUBJECT = /(-\s?\d+\s?%|promo|soldes|black friday|réduction|offre|gratuit|gagn)/i;

/**
 * Explainable, rule-based classification. Anything that doesn't clearly look
 * automated stays in "primary": a missed sort is better than a hidden email.
 */
export function classify(email: Email, rules: SenderRules): Category {
  const sender = email.from.email.toLowerCase();
  const rule = rules[sender];
  if (rule) return rule;

  const domain = sender.split('@')[1] ?? '';
  if (SOCIAL_DOMAINS.some((d) => domain === d || domain.endsWith(`.${d}`))) return 'social';

  const bulk =
    email.headers?.listUnsubscribe || email.headers?.precedence === 'bulk' || email.headers?.precedence === 'list';
  if (!bulk) return 'primary';

  return PROMOTIONAL_SUBJECT.test(email.subject) ? 'promotions' : 'newsletters';
}
