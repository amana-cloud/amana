import { serveRemoteImages } from './mail';
import { expect, test } from './test';

/** The app's own Content-Security-Policy (vite.config.ts): what it forbids, and that the app keeps working under it. */

test('the app sets a policy that allows its own scripts only, no plugins and no base URL', async ({ page }) => {
  await page.goto('/');
  const policy = await page.locator('meta[http-equiv="Content-Security-Policy"]').getAttribute('content');
  expect(policy).toMatch(/default-src 'self'/);
  expect(policy).toMatch(/script-src 'self'/);
  expect(policy).toMatch(/object-src 'none'/);
  expect(policy).toMatch(/base-uri 'none'/);
});

test('the app runs under the policy, an HTML message and its images included', async ({ mailbox, page }) => {
  const violations: string[] = [];
  page.on('console', (message) => {
    if (/Content Security Policy/i.test(message.text())) {
      violations.push(message.text());
    }
  });
  await page.exposeFunction('reportViolation', (text: string) => violations.push(text));
  await page.evaluate(() => {
    document.addEventListener('securitypolicyviolation', (e) =>
      (window as unknown as { reportViolation: (t: string) => void }).reportViolation(
        `${e.violatedDirective} ${e.blockedURI}`,
      ),
    );
  });

  await serveRemoteImages(page);
  const STATEMENT = 'Votre relevé de novembre est disponible';
  await mailbox.openConversation(STATEMENT);
  const frame = mailbox.reader.frameLocator('iframe');
  await expect(frame.getByRole('heading', { name: STATEMENT })).toBeVisible();
  await mailbox.reader.getByRole('button', { name: 'Afficher les images' }).click();
  const logo = frame.locator('img[alt="Banque Horizon"]');
  await expect.poll(() => logo.evaluate((img: HTMLImageElement) => img.naturalWidth)).toBeGreaterThan(0);
  expect(violations).toEqual([]);
});
