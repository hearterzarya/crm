import { expect, test } from '@playwright/test';

test('a sales agent only sees the sections their role allows', async ({ page }) => {
  await page.goto('/');
  const nav = page.getByRole('navigation', { name: 'Main' });
  await expect(nav.getByRole('link', { name: 'All Leads' })).toBeVisible();
  for (const hidden of ['Payments', 'Team Management', 'Audit Logs', 'GoHighLevel Integration', 'Import & Export']) {
    await expect(nav.getByRole('link', { name: hidden })).toHaveCount(0);
  }
});

test('the server refuses pages a sales agent opens directly', async ({ page }) => {
  await page.goto('/payments');
  await expect(page.getByText('You do not have access to this')).toBeVisible();
  await page.goto('/audit');
  await expect(page.getByText('You do not have access to this')).toBeVisible();
});

test('signing out ends the session', async ({ page }) => {
  await page.goto('/');
  await page.getByRole('button', { name: 'Sign out' }).click();
  await expect(page).toHaveURL(/\/login/);
  await page.goto('/leads');
  await expect(page).toHaveURL(/\/login/);
});
