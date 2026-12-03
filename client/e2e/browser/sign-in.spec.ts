import { expect, test } from '@playwright/test';

/**
 * Sign-in against a stand-in identity provider (routed in the browser): the
 * real one is covered by e2e/stack. Needs VITE_OIDC_ISSUER (.env.example).
 */

const DISCOVERY = '**/.well-known/openid-configuration';
const AUTHORIZE = 'https://provider.example/authorize';

test('a provider that was unreachable is tried again on the next sign-in', async ({ page }) => {
  let up = false;
  await page.route(DISCOVERY, (route) =>
    up
      ? route.fulfill({
          json: {
            issuer: 'https://provider.example',
            authorization_endpoint: AUTHORIZE,
            token_endpoint: 'https://provider.example/token',
          },
        })
      : route.fulfill({ status: 503 }),
  );
  await page.route(`${AUTHORIZE}?*`, (route) => route.fulfill({ body: 'Provider sign-in page' }));

  await page.goto('/');
  const signIn = page.getByRole('button', { name: 'Se connecter' });
  await signIn.click();
  await expect(page.getByText('Impossible de joindre le serveur mail')).toBeVisible();

  // The provider has started: no reload needed.
  up = true;
  await signIn.click();
  await expect(page).toHaveURL(/^https:\/\/provider\.example\/authorize\?.*code_challenge_method=S256/);
});
