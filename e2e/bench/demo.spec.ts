import { expect, test, type Page } from '@playwright/test';

/** The public demo: two devices with their own databases and one server. */
const device = (page: Page, name: 'Phone' | 'Laptop') => {
  const panel = page.getByRole('region', { name });
  return {
    panel,
    network: panel.getByRole('switch'),
    titles: () =>
      panel.getByLabel('Task name').evaluateAll((inputs) =>
        inputs.map((input) => (input as HTMLInputElement).value),
      ),
    async add(title: string) {
      await panel.getByPlaceholder('New task').fill(title);
      await panel.getByRole('button', { name: 'Add' }).click();
    },
  };
};

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('wsd-demo-locale', 'en'));
  await page.goto('/');
  await expect.poll(device(page, 'Phone').titles).toHaveLength(3);
  await expect.poll(device(page, 'Laptop').titles).toHaveLength(3);
});

test('demo: offline edits wait, then reach the other device and tab', async ({ page, context }) => {
  const phone = device(page, 'Phone');
  const laptop = device(page, 'Laptop');
  const secondTab = await context.newPage();
  await secondTab.goto('/');

  await phone.network.click({ force: true });
  await expect(phone.panel.getByText('Offline.')).toBeVisible();
  await phone.add('from the phone');
  await expect(phone.panel.getByText('not sent')).toHaveCount(1);
  await expect(phone.panel.getByText('1 change waiting')).toBeVisible();
  await laptop.add('from the laptop');
  await expect(laptop.panel.getByText('Everything is synced')).toBeVisible();
  expect(await phone.titles()).not.toContain('from the laptop');
  expect(await laptop.titles()).not.toContain('from the phone');

  await phone.network.click({ force: true });
  const all = expect.arrayContaining(['from the phone', 'from the laptop']);
  await expect.poll(phone.titles).toEqual(all);
  await expect.poll(laptop.titles).toEqual(all);
  await expect.poll(device(secondTab, 'Laptop').titles).toEqual(all);
  await expect(phone.panel.getByText('not sent')).toHaveCount(0);

  await page.reload();
  await expect.poll(phone.titles).toEqual(all);
  await page.getByRole('button', { name: 'Start over' }).click();
  for (const side of [phone, laptop]) {
    await expect
      .poll(side.titles)
      .toEqual(['Check the pump', 'Photograph the meter', 'Sign the report']);
  }
});

test('demo: the story ends with both edits on both devices', async ({ page }) => {
  await page.getByRole('button', { name: 'Show me' }).click();
  await expect(page.getByText('Nothing was lost.')).toBeVisible({ timeout: 25_000 });
  for (const name of ['Phone', 'Laptop'] as const) {
    const { panel, titles } = device(page, name);
    expect(await titles()).toContain('Check the pump and the valve');
    await expect(
      panel.getByRole('checkbox', { name: 'Done: Check the pump and the valve' }),
    ).toBeChecked();
    await expect(panel.getByText('Everything is synced')).toBeVisible();
  }
});
