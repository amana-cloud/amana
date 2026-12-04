import { expect, signIn, test } from './stack';

test('calendar notifications extend beyond the sidebar and remain interactive', async ({ page }) => {
  await signIn(page, 'moi');
  await page.goto('/calendar');
  const bell = page
    .getByRole('button', { name: /notifications/i })
    .filter({ visible: true })
    .first();
  await bell.click();
  const panel = page.getByRole('dialog', { name: 'Notifications' });
  await expect(panel).toBeVisible();
  await expect
    .poll(() =>
      panel.evaluate((el) => {
        const rect = el.getBoundingClientRect();
        const right = rect.right - 12;
        return (
          right > (el.closest('aside')?.getBoundingClientRect().right ?? Infinity) &&
          el.contains(document.elementFromPoint(right, rect.top + 16))
        );
      }),
    )
    .toBe(true);
  await page.keyboard.press('Escape');
  await expect(panel).toBeHidden();
  await expect(bell).toBeFocused();
});
