import { expect, test } from './fixtures';
import { getHarperHighlights } from './testUtils';

const TEST_PAGE_URL = 'http://localhost:8081/shadow_root.html';

/** The field's text, read through the shadow roots Playwright locators pierce. */
const textOf = (field: import('@playwright/test').Locator) =>
	field.evaluate((el) =>
		'value' in el ? (el as HTMLTextAreaElement).value : (el.textContent ?? ''),
	);

for (const id of ['shadow-textarea', 'shadow-editable', 'shadow-late']) {
	test(`Fields inside an open shadow root get underlines and fixes (${id}).`, async ({ page }) => {
		await page.goto(TEST_PAGE_URL);
		const field = page.locator(`#${id}`);
		await expect(field).toBeVisible();
		await expect(getHarperHighlights(page)).toHaveCount(3, { timeout: 24000 });

		await field.click();
		const fieldBox = (await field.boundingBox())!;
		const centers = await getHarperHighlights(page).evaluateAll((els) =>
			els.map((e) => {
				const r = e.getBoundingClientRect();
				return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
			}),
		);
		const center = centers.find((c) => c.y >= fieldBox.y && c.y <= fieldBox.y + fieldBox.height);
		expect(center).toBeTruthy();
		await page.mouse.click(center!.x, center!.y);

		const suggestion = page.getByTitle('Replace with “claims”');
		await expect(suggestion).toBeVisible();
		await suggestion.click({ delay: 50 });
		await expect.poll(() => textOf(field)).toBe('He claims to have it.');
	});
}
