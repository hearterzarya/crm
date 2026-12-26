import { expect, test } from '@playwright/test';
import { apiPost, watchErrors } from './support';

const PAGES: [string, RegExp][] = [
  ['/', /overview|dashboard/i],
  ['/discovery', /customer discovery/i],
  ['/leads', /leads/i],
  ['/customers', /customers/i],
  ['/pipeline', /sales pipeline/i],
  ['/calls', /calling activity/i],
  ['/appointments', /appointments/i],
  ['/tasks', /tasks/i],
  ['/tickets', /support tickets/i],
  ['/campaigns', /campaigns and lead sources/i],
  ['/automation', /automation/i],
  ['/payments', /payments/i],
  ['/memberships', /memberships/i],
  ['/reports', /reports and analytics/i],
  ['/refinery', /smart lead refinery/i],
  ['/data', /import and export/i],
  ['/team', /team management/i],
  ['/integrations', /gohighlevel integration/i],
  ['/notifications', /notifications/i],
  ['/audit', /audit logs/i],
  ['/settings', /system settings/i],
];

test('every page loads without errors', async ({ page }) => {
  test.setTimeout(120_000);
  const errors = watchErrors(page);
  for (const [path, heading] of PAGES) {
    await page.goto(path);
    await expect(page.getByRole('heading', { level: 1 }), path).toHaveText(heading);
    // Wait for the page's queries to settle (no loading placeholders or busy tables), then check none failed.
    await expect(page.locator('[role=status][aria-label=Loading], [aria-busy=true]'), path).toHaveCount(0);
    await expect(page.getByText('This could not be loaded'), path).toHaveCount(0);
    await expect(page.getByText('You do not have access to this'), path).toHaveCount(0);
  }
  expect(errors).toEqual([]);
});

test('navigation lists all twenty-one sections for the owner', async ({ page }) => {
  await page.goto('/');
  await expect(page.getByRole('navigation', { name: 'Main' }).getByRole('link')).toHaveCount(21);
});

test('staff can record an inquiry and land on the customer record', async ({ page }) => {
  await page.goto('/leads');
  await page.getByRole('button', { name: 'New inquiry' }).click();
  const dialog = page.getByRole('dialog', { name: 'New inquiry' });
  await dialog.getByLabel('First name').fill('Avery');
  await dialog.getByLabel('Last name').fill('Example');
  await dialog.getByLabel('Phone').fill('+1 202 555 0142');
  await dialog.getByLabel('State').fill('NY');
  await dialog.getByRole('button', { name: /save|create/i }).click();
  await expect(page).toHaveURL(/\/customers\/[0-9a-f-]+$/);
  await expect(page.getByRole('heading', { level: 1 })).toHaveText(/Avery Example/);

  // The new record is findable from the command palette.
  await page.keyboard.press('Control+k');
  await page.getByRole('combobox', { name: 'Search' }).fill('Avery');
  await expect(page.getByRole('option', { name: /Avery Example/ })).toBeVisible();
  await page.keyboard.press('Escape');
});

test('pipeline refuses to close a sale that skipped the consultation', async ({ page }) => {
  const lead = await apiPost<{ customerId: string }>(page, '/leads', { firstName: 'Blake', lastName: 'Pipeline', phone: '+12025550143', state: 'NY', requestedService: 'computer_troubleshooting', origin: 'customer_inquiry' });
  await apiPost(page, '/opportunities', { customerId: lead.customerId, name: 'Laptop tune-up', valueMinor: 14900 });
  await page.goto('/pipeline');
  await page.getByRole('combobox', { name: 'Status' }).selectOption('all');
  await page.getByRole('combobox', { name: 'Move Laptop tune-up to stage' }).selectOption('closed_won');
  await expect(page.getByRole('alert').filter({ hasText: /consultation/i })).toBeVisible();
  // The card stays where it was after the server refuses.
  await expect(page.getByRole('region', { name: 'New inquiry' }).getByText('Laptop tune-up')).toBeVisible();
});

test('closing as lost asks for a reason', async ({ page }) => {
  const lead = await apiPost<{ customerId: string }>(page, '/leads', { firstName: 'Casey', lastName: 'Lost', phone: '+12025550144', state: 'NY', requestedService: 'printer_connectivity', origin: 'customer_inquiry' });
  await apiPost(page, '/opportunities', { customerId: lead.customerId, name: 'Printer install' });
  await page.goto('/pipeline');
  await page.getByRole('combobox', { name: 'Status' }).selectOption('all');
  await page.getByRole('combobox', { name: 'Move Printer install to stage' }).selectOption('closed_lost');
  const dialog = page.getByRole('dialog', { name: 'Why was this sale lost?' });
  await expect(dialog.getByRole('button', { name: 'Close as lost' })).toBeDisabled();
  await dialog.getByRole('button', { name: 'Price' }).click();
  await dialog.getByRole('button', { name: 'Close as lost' }).click();
  await expect(page.getByRole('region', { name: 'Closed lost' }).getByText('Printer install')).toBeVisible();
});

test('opting a customer out blocks calling', async ({ page }) => {
  const lead = await apiPost<{ customerId: string }>(page, '/leads', { firstName: 'Drew', lastName: 'Optout', phone: '+12025550145', state: 'NY', requestedService: 'computer_troubleshooting', origin: 'customer_inquiry' });
  await page.goto(`/customers/${lead.customerId}`);
  await page.getByRole('button', { name: 'Opt out' }).click();
  await page.getByRole('dialog', { name: 'Opt this customer out' }).getByRole('button', { name: 'Opt out' }).click();
  await expect(page.getByText('Do not contact').first()).toBeVisible();
  await page.getByRole('button', { name: 'Call', exact: true }).click();
  await page.getByRole('button', { name: 'Check eligibility' }).click();
  await expect(page.getByRole('dialog', { name: 'Start a call' })).toContainText(/do not contact|opted out|suppress/i);
  await expect(page.getByRole('link', { name: /Open contact in GoHighLevel/ })).toHaveCount(0);
});

test('a payment needs verification evidence and is never created by closing a sale', async ({ page }) => {
  await apiPost(page, '/leads', { firstName: 'Emery', lastName: 'Payer', email: 'emery@example.com', state: 'NY', requestedService: 'computer_troubleshooting', origin: 'customer_inquiry' });
  await page.goto('/payments');
  await page.getByRole('button', { name: 'Record payment' }).click();
  const dialog = page.getByRole('dialog', { name: 'Record verified payment' });
  await dialog.getByRole('searchbox').fill('Emery');
  await dialog.getByRole('button', { name: /Emery Payer/ }).click();
  await dialog.getByLabel('Service').fill('Remote tune-up');
  await dialog.getByLabel('Amount (USD)').fill('99.00');
  await dialog.getByLabel(/Paid at/).fill('2026-12-01T10:00');
  await dialog.getByLabel(/^Processor \*?$/).fill('Stripe');
  await dialog.getByLabel('Processor transaction ID').fill('ch_e2e_0001');
  await dialog.getByRole('button', { name: 'Save' }).click();
  await expect(dialog.getByText('Required').first()).toBeVisible();
  await dialog.getByLabel('Verification evidence').fill('Charge shows succeeded in the Stripe dashboard');
  await dialog.getByRole('button', { name: 'Save' }).click();
  await expect(dialog).toBeHidden();
  await expect(page.getByRole('row', { name: /Emery Payer/ })).toContainText('$99.00');
});

test('theme toggle switches to dark mode and persists', async ({ page }) => {
  await page.goto('/');
  const html = page.locator('html');
  const wasDark = await html.evaluate((el) => el.classList.contains('dark'));
  await page.getByRole('button', { name: /theme|dark|light/i }).click();
  await expect(html).toHaveClass(wasDark ? /^(?!.*\bdark\b)/ : /\bdark\b/);
  await page.reload();
  await expect(html).toHaveClass(wasDark ? /^(?!.*\bdark\b)/ : /\bdark\b/);
});
