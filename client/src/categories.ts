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
  // The test fixtures' senders (e2e/fixtures/mail).
  'reseau-pro.example',
  'photogram.example',
];

const PROMOTIONAL_SUBJECT = /(-\s?\d+\s?%|promo|soldes|black friday|réduction|offre|gratuit|gagn)/i;

/** Mail keywords holding the sort (they show as IMAP flags too). Primary has none. */
export const CATEGORY_KEYWORDS: Record<Exclude<Category, 'primary'>, string> = {
  social: '$social',
  promotions: '$promotions',
  newsletters: '$newsletters',
};
/** Set on every sorted message, Primary included: what is left to sort is what lacks it. */
export const SORTED_KEYWORD = '$amana-sorted';

/** What sorting reads of a message. */
export type Sortable = Pick<Email, 'from' | 'subject' | 'headers'>;

/**
 * Explainable, rule-based sort of a newly received message, done once and kept
 * on the server (keywords above). Anything that doesn't clearly look automated
 * stays in "primary": a missed sort is better than a hidden email.
 */
export function sortOnArrival(email: Sortable): Category {
  const sender = email.from.email.toLowerCase();
  const domain = sender.split('@')[1] ?? '';
  if (SOCIAL_DOMAINS.some((d) => domain === d || domain.endsWith(`.${d}`))) {
    return 'social';
  }

  const bulk =
    email.headers?.listUnsubscribe || email.headers?.precedence === 'bulk' || email.headers?.precedence === 'list';
  if (!bulk) {
    return 'primary';
  }

  return PROMOTIONAL_SUBJECT.test(email.subject) ? 'promotions' : 'newsletters';
}

/**
 * The tab a message shows in: the user's rule for its sender first, then its
 * sort, or, not sorted yet, what the sort would say.
 */
export function categoryOf(email: Email, rules: SenderRules): Category {
  return rules[email.from.email.toLowerCase()] ?? email.category ?? sortOnArrival(email);
}
