import { test as base, expect, type Locator, type Page } from '@playwright/test';

/** The app, opened on its demo data (generated with a fixed seed: same mailbox every run). */
export class Mailbox {
  readonly list: Locator;
  readonly reader: Locator;

  constructor(readonly page: Page) {
    this.list = page.getByRole('region', { name: 'Conversations' });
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
    if (!(await sidebar.isVisible())) await this.list.getByRole('button', { name: 'Menu' }).click();
    return sidebar.getByRole('button', { name });
  }

  async goTo(folder: string) {
    await (await this.sidebarButton(new RegExp(`^${folder}`))).click();
    await expect(this.list.getByRole('heading', { level: 2, name: folder })).toBeVisible();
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
