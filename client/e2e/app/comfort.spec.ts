import type { Page } from '@playwright/test';
import { joinGroup, leaveGroup } from '../fixtures/groups';
import { resetSettings } from '../fixtures/settings';
import { test as base, expect, type Mailbox } from './signed-in';

/**
 * The person sends as the support team too: a member of its group, with its shared mailbox. Their
 * settings are put back before each test.
 */
const test = base.extend<{ settings: undefined }, { support: undefined }>({
  settings: [
    async ({ person }, use) => {
      await resetSettings(person);
      await use(undefined);
    },
    { auto: true },
  ],
  support: [
    async ({ person }, use) => {
      await joinGroup(person, 'support');
      await use(undefined);
      await leaveGroup(person, 'support');
    },
    { scope: 'worker', auto: true, timeout: 90_000 },
  ],
});

const openSettings = async (mailbox: Mailbox) => {
  await (await mailbox.sidebarButton('Paramètres')).click();
  return mailbox.page.getByRole('dialog', { name: 'Paramètres' });
};

const setSignature = async (mailbox: Mailbox, address: string, text: string) => {
  const settings = await openSettings(mailbox);
  const field = settings.getByRole('group', { name: `Signature pour ${address}` });
  await field.getByRole('textbox').fill(text);
  await field.getByRole('button', { name: 'Enregistrer' }).click();
  await expect(field.getByRole('status')).toHaveText('Signature enregistrée.');
  await settings.getByRole('button', { name: 'Fermer' }).click();
  // On small screens, the side panel the settings were opened from closes too.
  const backdrop = mailbox.page.getByRole('button', { name: 'Fermer le menu' });
  // Clicked at its right edge: the panel lies over its left part.
  const box = (await backdrop.isVisible()) ? await backdrop.boundingBox() : null;
  if (box) {
    await backdrop.click({ position: { x: box.width - 8, y: box.height / 2 } });
  }
};

const body = (page: Page) =>
  page
    .getByRole('dialog')
    .filter({ has: page.getByRole('button', { name: 'Fermer et enregistrer' }) })
    .getByPlaceholder('Votre message…');

test('a new message gets the signature of the address it is sent from', async ({ mailbox, page }) => {
  await setSignature(mailbox, mailbox.person.email, 'Moi\nAmana');
  await setSignature(mailbox, 'support@amana.test', 'Le support');

  await (await mailbox.sidebarButton('Nouveau message')).click();
  await expect(body(page)).toHaveValue('\n\n-- \nMoi\nAmana');
  // The text typed stays; the signature follows the sender.
  await body(page).press('Home');
  await body(page).pressSequentially('Bonjour,');
  const composer = page
    .getByRole('dialog')
    .filter({ has: page.getByRole('button', { name: 'Fermer et enregistrer' }) });
  await composer.getByRole('combobox', { name: 'De' }).selectOption({ label: 'Support <support@amana.test>' });
  await expect(body(page)).toHaveValue('Bonjour,\n\n-- \nLe support');
});

test.describe('a reply', () => {
  test.use({ mail: true });
  test('a reply has the signature above the quoted message; a signature changed by hand stays', async ({
    mailbox,
    page,
  }) => {
    await setSignature(mailbox, mailbox.person.email, 'Moi');
    await setSignature(mailbox, 'support@amana.test', 'Le support');
    await mailbox.openConversation("Point d'équipe de jeudi");
    await mailbox.reader.getByRole('button', { name: /^Répondre à/ }).click();
    const text = await body(page).inputValue();
    expect(text.startsWith('\n\n-- \nMoi\n\n\n')).toBe(true);

    // Edited, it is the person's own text: changing the sender leaves it.
    await body(page).fill('Merci !\n\n-- \nMoi, en vacances');
    const composer = page
      .getByRole('dialog')
      .filter({ has: page.getByRole('button', { name: 'Fermer et enregistrer' }) });
    await composer.getByRole('combobox', { name: 'De' }).selectOption({ label: 'Support <support@amana.test>' });
    await expect(body(page)).toHaveValue('Merci !\n\n-- \nMoi, en vacances');
  });
});

test('the automatic reply is set with its days and message, and kept', async ({ mailbox }) => {
  let settings = await openSettings(mailbox);
  const section = settings.getByRole('region', { name: 'Réponse automatique' });
  await section.getByRole('switch', { name: /Répondre automatiquement/ }).check();
  await section.getByRole('button', { name: 'Enregistrer' }).click();
  await expect(section.getByRole('alert')).toHaveText('Écrivez le message à envoyer.');

  await section.getByLabel('Message').fill('Je suis absent, je vous réponds à mon retour.');
  await section.getByLabel('Premier jour').fill('2026-12-21');
  await section.getByLabel('Dernier jour').fill('2026-12-20');
  await section.getByRole('button', { name: 'Enregistrer' }).click();
  await expect(section.getByRole('alert')).toHaveText('Le dernier jour doit venir après le premier.');
  await section.getByLabel('Dernier jour').fill('2027-01-04');
  await section.getByLabel('Objet').fill('Absent jusqu’au 4 janvier');
  await section.getByRole('button', { name: 'Enregistrer' }).click();
  await expect(section.getByRole('status')).toHaveText('Réponse automatique enregistrée.');
  await settings.getByRole('button', { name: 'Fermer' }).click();

  settings = await openSettings(mailbox);
  const again = settings.getByRole('region', { name: 'Réponse automatique' });
  await expect(again.getByText('Réponse automatique active jusqu’au 4 janvier 2027 inclus.')).toBeVisible();
  await expect(again.getByLabel('Message')).toHaveValue('Je suis absent, je vous réponds à mon retour.');
  await expect(again.getByLabel('Premier jour')).toHaveValue('2026-12-21');
  await expect(again.getByLabel('Objet')).toHaveValue('Absent jusqu’au 4 janvier');
});

test('notifications of new mail are turned on once the browser allows them', async ({ mailbox, page }) => {
  await page.evaluate(() => {
    // The browser's notifications, asking the person once: they allow them.
    let permission: NotificationPermission = 'default';
    const FakeNotification = {
      get permission() {
        return permission;
      },
      requestPermission: async () => {
        permission = 'granted';
        return permission;
      },
    };
    Object.defineProperty(window, 'Notification', { value: FakeNotification, configurable: true });
  });
  const settings = await openSettings(mailbox);
  const toggle = settings.getByRole('switch', { name: /Nouveaux messages/ });
  await expect(toggle).not.toBeChecked();
  await toggle.check();
  await expect(toggle).toBeChecked();
});

test('choosing a sender with a signature adds it after what is written', async ({ mailbox, page }) => {
  await setSignature(mailbox, 'support@amana.test', 'Le support');
  await (await mailbox.sidebarButton('Nouveau message')).click();
  await expect(body(page)).toHaveValue('');
  await body(page).fill('Bonjour,');
  const composer = page
    .getByRole('dialog')
    .filter({ has: page.getByRole('button', { name: 'Fermer et enregistrer' }) });
  await composer.getByRole('combobox', { name: 'De' }).selectOption({ label: 'Support <support@amana.test>' });
  await expect(body(page)).toHaveValue('Bonjour,\n\n-- \nLe support');
  // The person's own address, the first.
  await composer.getByRole('combobox', { name: 'De' }).selectOption({ index: 0 });
  await expect(body(page)).toHaveValue('Bonjour,');
});
