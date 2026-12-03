import { test as base, expect, type Locator, type Page } from '@playwright/test';
import type { DemoControls } from '../../src/mail/demo';

declare global {
  interface Window {
    /** The demo's "server", as another client changes it (src/mail/demo.ts). */
    amanaDemo: DemoControls;
  }
}

/** The app, opened on its demo data (generated with a fixed seed: same mailbox every run). */
export class Mailbox {
  readonly search: Locator;
  readonly list: Locator;
  readonly reader: Locator;

  /** `listName`: "Messages" when the list's rows are messages ("Group by conversation" off). */
  constructor(
    readonly page: Page,
    listName = 'Conversations',
  ) {
    this.search = page.getByRole('searchbox', { name: 'Rechercher', exact: true });
    this.list = page.getByRole('region', { name: listName });
    this.reader = page.getByRole('region', { name: 'Lecture' });
  }

  async open() {
    await this.page.goto('/');
    await this.page.getByRole('button', { name: 'Explorer avec des données de démo' }).click();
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
    if ((await menu.isVisible()) && !(await open.isVisible())) await menu.click();
    return sidebar.getByRole('button', { name });
  }

  async goTo(folder: string) {
    await (await this.sidebarButton(new RegExp(`^${folder}`))).click();
    await expect(this.list.getByRole('heading', { level: 2, name: folder })).toBeVisible();
  }

  /** Opens the account panel, from the account button at the bottom of the sidebar. */
  async openAccount(): Promise<Locator> {
    await (await this.sidebarButton(/moi@amana\.test/)).click();
    const panel = this.page.getByRole('dialog', { name: 'Compte' });
    await expect(panel).toBeVisible();
    return panel;
  }

  /** The latest notification. */
  get toast(): Locator {
    return this.page.getByRole('status').last();
  }
}

export const test = base.extend<{ mailbox: Mailbox }>({
  mailbox: async ({ page }, use) => {
    const mailbox = new Mailbox(page);
    await mailbox.open();
    await use(mailbox);
  },
});

export { expect };
