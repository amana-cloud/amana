import { loadCalendars } from '../fixtures/calendar';
import { test as base, Mailbox } from './test';

/**
 * The app's tests, with the calendar fixtures loaded first: before the app signs in, as the
 * calendar shared with the person is part of their session.
 */
export const mailTest = base.extend<{ calendars: undefined }>({
  calendars: [
    async ({ person }, use) => {
      await loadCalendars(person);
      await use(undefined);
    },
    // Set up before the other fixtures, the mailbox (which signs in) among them.
    { auto: true, timeout: 60_000 },
  ],
});

/**
 * The calendar's own tests: signed in on whatever mail the account has, not the mail fixtures. The
 * mail server holds at most a thousand recent uploads of an account, and those take forty a test.
 */
export const test = mailTest.extend({
  mailbox: async ({ page, person }, use) => {
    const mailbox = new Mailbox(page, person);
    await mailbox.open();
    await use(mailbox);
  },
});

export { expect, Mailbox } from './test';
