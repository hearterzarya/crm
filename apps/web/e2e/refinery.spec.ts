import { expect, test } from '@playwright/test';
import { HEADERS, syntheticRows } from '../../api/test/refinery-synthetic.js';
import { watchErrors } from './support';

/** A synthetic database (555 numbers, example.com emails) small enough for a browser test. */
function syntheticCsv(rows: number) {
  const cell = (v: string) => (/[",\n]/.test(v) ? `"${v.replaceAll('"', '""')}"` : v);
  const lines = [HEADERS.standard.map(cell).join(',')];
  // Recent dates relative to today, so the recency factor is exercised.
  const gen = syntheticRows(rows, 'standard', 3, Date.now());
  for (let s = gen.next(); !s.done; s = gen.next()) lines.push(s.value.map(cell).join(','));
  return Buffer.from(`${lines.join('\n')}\n`);
}

const shot = async (page: import('@playwright/test').Page, name: string) => {
  if (process.env.SHOT_DIR) await page.screenshot({ path: `${process.env.SHOT_DIR}/${name}.png`, fullPage: true });
};

test('the refinery takes a database from upload to refined files and reviewed, declared leads in one click', async ({ page }) => {
  test.setTimeout(180_000);
  const errors = watchErrors(page);
  await page.goto('/refinery');
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Smart Lead Refinery');
  await page.getByRole('button', { name: 'Upload database' }).click();

  // 1. Upload
  await expect(page.getByRole('list', { name: 'Refinement steps' })).toBeVisible();
  await shot(page, '1-upload');
  await page.getByLabel('Choose a CSV or XLSX file').setInputFiles({ name: 'synthetic-leads.csv', mimeType: 'text/csv', buffer: syntheticCsv(3000) });

  // 2. Automatic analysis: every column recognized, nothing to fill in.
  await expect(page.getByRole('heading', { name: 'Columns found' })).toBeVisible({ timeout: 30_000 });
  await expect(page.getByText(`${HEADERS.standard.length} columns recognized`)).toBeVisible();
  await expect(page.getByRole('row', { name: /^Consent Date Consent timestamp Automatic/ })).toBeVisible();
  await shot(page, '2-analysis');
  // Advanced settings are optional; here only the lead limit changes.
  await page.getByRole('button', { name: /Advanced settings/ }).click();
  await expect(page.getByLabel('Phone', { exact: true })).toHaveValue('Phone');
  await expect(page.getByLabel('States')).toHaveValue('FL');
  await page.getByRole('button', { name: '500', exact: true }).click();
  await page.getByRole('button', { name: 'Refine database' }).click();

  // 3. Both engines run on a real worker; the result files are made automatically.
  await expect(page).toHaveURL(/\/refinery\/[0-9a-f-]+$/);
  await expect(page.getByRole('heading', { name: 'Download results' })).toBeVisible({ timeout: 90_000 });
  const file = (name: string) => page.getByRole('listitem').filter({ hasText: `${name}.xlsx` });
  await expect(file('Refined_Database').getByRole('link', { name: /Download/ })).toBeVisible({ timeout: 60_000 });
  await expect(file('Processing_Report').getByRole('link', { name: /Download/ })).toBeVisible({ timeout: 30_000 });
  // Qualified leads wait for the administrator's own declaration.
  await expect(file('Qualified_Leads')).toContainText('Locked until the data source is declared');
  await shot(page, '3-results');
  await page.getByLabel('Where did this database come from?').fill('Synthetic test data generated for the automated browser test');
  await page.getByLabel(/I confirm this business is authorized/).check();
  await page.getByRole('button', { name: 'Record declaration' }).click();
  await expect(page.getByRole('heading', { name: 'Data source declared' })).toBeVisible();
  await expect(file('Qualified_Leads').getByRole('link', { name: /Download/ })).toBeVisible({ timeout: 30_000 });

  // Review qualified leads and explain one
  await page.getByRole('tab', { name: /Qualified leads/ }).click();
  const rows = page.getByRole('table', { name: 'Records' }).locator('tbody tr');
  await expect(rows.first()).toBeVisible();
  await shot(page, '4-qualified');
  await rows.first().click();
  const drawer = page.getByRole('dialog');
  await expect(drawer.getByRole('heading', { name: 'Checks' })).toBeVisible();
  await expect(drawer.getByText('Age, retirement, technical skill')).toBeVisible();
  await drawer.getByRole('button', { name: 'Close' }).click();

  // Authorization review: approve one quarantined record for phone only.
  await page.getByRole('tab', { name: /Authorization review/ }).click();
  await page.getByRole('table', { name: 'Records' }).locator('tbody tr').first().getByLabel('Select row').check();
  await page.getByRole('button', { name: 'Approve…' }).click();
  const dialog = page.getByRole('dialog', { name: /Approve contact authorization/ });
  await dialog.getByLabel('Phone calls').check();
  await dialog.getByLabel('Basis').fill('Verified the recorded inbound call for this inquiry');
  await dialog.getByRole('button', { name: 'Approve', exact: true }).click();
  await expect(page.getByText('1 record approved')).toBeVisible();

  // GoHighLevel is not connected in the test workspace: the tab says so and offers nothing to push.
  await page.getByRole('tab', { name: 'GoHighLevel' }).click();
  await expect(page.getByText('GoHighLevel is not connected')).toBeVisible();

  expect(errors).toEqual([]);
});
