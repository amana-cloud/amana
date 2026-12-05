import { test as base, expect, type Locator, type Page } from '@playwright/test';
import { ensurePerson, type Person, refillMail } from '../fixtures/load';
import { signIn } from '../stack/stack';

/**
 * The app against the real stack, on the fixtures (e2e/fixtures): each worker has a test account
 * of its own, put back as the fixture mail has it before each test that opens the mailbox.
 * Workers do not share an account, so they run side by side. E2E_ACCOUNTS names the accounts
 * (`e2e` by default: e2e-0, e2e-1…), for runs that share a stack.
 */

const PREFIX = process.env.E2E_ACCOUNTS ?? 'e2e';

/** The app, signed in as the worker's account, on its fixture mailbox. */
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

export const test = base.extend<{ mailbox: Mailbox }, { person: Person }>({
  person: [
    // biome-ignore lint/correctness/noEmptyPattern: Playwright reads the fixtures a fixture uses from its first argument.
    async ({}, use, worker) => use(await ensurePerson(`${PREFIX}-${worker.parallelIndex}`)),
    { scope: 'worker', timeout: 90_000 },
  ],
  mailbox: async ({ page, person }, use) => {
    await refillMail(person);
    const mailbox = new Mailbox(page, person);
    await mailbox.open();
    await use(mailbox);
  },
});

export { expect };
