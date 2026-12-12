import { refillMail } from '../fixtures/load';
import { test as base, Mailbox } from './test';

/**
 * The app signed in on the test's account, its mailbox empty: for tests that read none of the
 * fixture mail, which spare the mail server its loading. With `mail`, the fixture mail is there, as
 * with ./test.
 */
export const test = base.extend<{ mail: boolean }>({
  mail: [false, { option: true }],
  mailbox: async ({ page, person, mail }, use) => {
    if (mail) {
      await refillMail(person);
    }
    const mailbox = new Mailbox(page, person);
    await mailbox.open();
    await use(mailbox);
  },
});

export { expect, Mailbox } from './test';
