import { test as base, expect, type Locator, type Page } from '@playwright/test';
import { ensurePerson, type Person, refillMail } from '../fixtures/load';
import { removeLeftovers, removeUserAndTheirs, signIn } from '../stack/stack';

/**
 * The app against the real stack, on the fixtures (e2e/fixtures): each test has a test account of
 * its own, made for it and removed after it with the accounts it made, so that nothing a test does,
 * nor anything still on its way when it ends, reaches another. A worker makes the accounts of its
 * next tests while the current one runs. E2E_ACCOUNTS starts their names (`e2e` by default), for
 * runs that share a stack.
 */

const PREFIX = process.env.E2E_ACCOUNTS ?? 'e2e';
/** The run's name (playwright.config.ts), shared by its workers. */
const RUN = process.env.E2E_RUN ?? Date.now().toString(36);
/** Starts a new name for each start of a worker in the run, a retry's included. */
const START = Date.now().toString(36);

/**
 * The accounts of one worker's tests, each made while the tests before run: a few ahead, as making
 * one takes longer than many tests.
 */
class Accounts {
  private static readonly AHEAD = 2;
  private made = 0;
  private readonly next: Promise<Person>[] = [];

  constructor(private readonly prefix: string) {}

  /** An account for the test starting, those of the next tests begun. */
  take(): Promise<Person> {
    while (this.next.length <= Accounts.AHEAD) {
      this.next.push(this.make());
    }
    return this.next.shift() as Promise<Person>;
  }

  /** The accounts made for tests that did not come. */
  async close() {
    const left = this.next.splice(0);
    for (const person of await Promise.all(left.map((p) => p.catch(() => null)))) {
      if (person) {
        await removeUserAndTheirs(person.username);
      }
    }
  }

  private make(): Promise<Person> {
    const made = ensurePerson(`${this.prefix}-${this.made++}`).then((person) => ({ ...person, worker: this.prefix }));
    // Awaited by the test that takes it, or by close.
    made.catch(() => {});
    return made;
  }
}

/** The app, signed in as the test's account, on its fixture mailbox. */
export class Mailbox {
  readonly search: Locator;
  readonly list: Locator;
  readonly reader: Locator;

  /** `listName`: "Messages" when the list's rows are messages ("Group by conversation" off). */
  constructor(
    readonly page: Page,
    readonly person: Person,
    listName = 'Conversations',
  ) {
    this.search = page.getByRole('searchbox', { name: 'Rechercher', exact: true });
    this.list = page.getByRole('region', { name: listName });
    this.reader = page.getByRole('region', { name: 'Lecture' });
  }

  async open() {
    await signIn(this.page, this.person.username);
    await expect(this.list.getByRole('heading', { name: 'Boîte de réception' })).toBeVisible();
  }

  /** The list row of a conversation, by its exact subject. */
  row(subject: string): Locator {
    return this.list.getByRole('listitem').filter({ has: this.page.getByText(subject, { exact: true }) });
  }

  async openConversation(subject: string) {
    await this.row(subject).getByRole('button').first().click();
    await expect(this.reader.getByRole('heading', { level: 1, name: subject })).toBeVisible();
  }

  /** A sidebar button; on small screens, the sidebar opens from the menu first if it is closed. */
  async sidebarButton(name: string | RegExp): Promise<Locator> {
    const sidebar = this.page.getByRole('complementary');
    // On small screens, opened from the menu unless it is open: read from its backdrop, as the
    // panel still shows for a moment while it slides away.
    const menu = this.list.getByRole('button', { name: 'Menu' });
    const open = this.page.getByRole('button', { name: 'Fermer le menu' });
    if ((await menu.isVisible()) && !(await open.isVisible())) {
      await menu.click();
    }
    return sidebar.getByRole('button', { name });
  }

  async goTo(folder: string) {
    await (await this.sidebarButton(new RegExp(`^${folder}`))).click();
    await expect(this.list.getByRole('heading', { level: 2, name: folder })).toBeVisible();
  }

  /** Opens the account panel, from the account button at the bottom of the sidebar. */
  async openAccount(): Promise<Locator> {
    await (await this.sidebarButton(new RegExp(this.person.email.replaceAll('.', '\\.')))).click();
    const panel = this.page.getByRole('dialog', { name: 'Compte' });
    await expect(panel).toBeVisible();
    return panel;
  }

  /** The latest notification. */
  get toast(): Locator {
    return this.page.getByRole('status').last();
  }
}

export const test = base.extend<{ mailbox: Mailbox; person: Person }, { accounts: Accounts }>({
  accounts: [
    // biome-ignore lint/correctness/noEmptyPattern: Playwright reads the fixtures a fixture uses from its first argument.
    async ({}, use, worker) => {
      // What earlier runs left; the run's own accounts are other workers'. "run" sets these
      // accounts apart from the stack tests' (e2e-team, e2e-call-first…), which stay.
      await removeLeftovers(`${PREFIX}-run`, (name) => name.startsWith(`${PREFIX}-run${RUN}-`));
      const prefix = `${PREFIX}-run${RUN}-${worker.parallelIndex}-${START}`;
      const accounts = new Accounts(prefix);
      await use(accounts);
      await accounts.close();
      // Mailboxes made again for the worker's removed accounts.
      await removeLeftovers(`${prefix}-`, () => false);
    },
    { scope: 'worker', timeout: 90_000 },
  ],
  person: [
    async ({ accounts }, use) => {
      const person = await accounts.take();
      await use(person);
      await removeUserAndTheirs(person.username);
    },
    { timeout: 90_000 },
  ],
  mailbox: async ({ page, person }, use) => {
    await refillMail(person);
    const mailbox = new Mailbox(page, person);
    await mailbox.open();
    await use(mailbox);
  },
});

export { expect };
