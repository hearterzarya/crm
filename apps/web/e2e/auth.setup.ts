import { expect, test as setup } from '@playwright/test';
import { state, totp } from './support';

setup('wrong password gets a generic error', async ({ page }) => {
  const s = state();
  await page.goto('/login');
  await page.getByLabel('Email').fill(s.agent.email);
  await page.getByLabel('Password').fill('not-the-password-1');
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page.getByRole('alert')).toContainText(/incorrect|invalid/i);
  await expect(page.getByRole('alert')).not.toContainText(/not found|no such user/i);
});

setup('owner signs in with password and authenticator code', async ({ page }) => {
  const s = state();
  await page.goto('/');
  await expect(page).toHaveURL(/\/login/);
  await page.getByLabel('Email').fill(s.owner.email);
  await page.getByLabel('Password').fill(s.password);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await page.getByLabel('Authentication code').fill(totp(s.owner.totpSecret));
  await page.getByRole('button', { name: 'Verify and sign in' }).click();
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
  await expect(page).not.toHaveURL(/\/login/);
  await page.context().storageState({ path: 'e2e/.auth/owner.json' });
});

setup('agent signs in', async ({ page }) => {
  const s = state();
  await page.goto('/login');
  await page.getByLabel('Email').fill(s.agent.email);
  await page.getByLabel('Password').fill(s.password);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page).not.toHaveURL(/\/login/);
  await page.context().storageState({ path: 'e2e/.auth/agent.json' });
});
