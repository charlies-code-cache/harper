import type { Page } from '@playwright/test';
import { expect, test } from './fixtures';
import { getHarperHighlights } from './testUtils';

const TEST_PAGE_URL = 'http://localhost:8081/inline_tags.html';

/** The editor's text exactly as the DOM holds it, so a U+00A0 shows up as one. */
const textOf = (page: Page, id: string) =>
	page.locator(`#${id}`).evaluate((el) => el.textContent ?? '');

const history = (page: Page, command: 'undo' | 'redo') =>
	page.evaluate((c) => document.execCommand(c), command);

for (const [id, before, after] of [
	['mid', 'He clais to have it.', 'He claims to have it.'],
	['end', 'He clais', 'He claims'],
] as const) {
	test(`Applying a fix to a word split by inline tags keeps the spaces beside it (${id}).`, async ({
		page,
	}) => {
		await page.goto(TEST_PAGE_URL);
		await expect(getHarperHighlights(page).first()).toBeVisible({ timeout: 24000 });

		await page.locator(`#${id}`).click();
		const box = await getHarperHighlights(page)
			.and(page.locator('[data-problem-text="clais"]'))
			.evaluateAll((els, editorId) => {
				const editor = document.getElementById(editorId)!.getBoundingClientRect();
				const r = els
					.map((e) => e.getBoundingClientRect())
					.find((b) => b.y >= editor.y - 1 && b.y < editor.bottom);
				return r && { x: r.x + r.width / 2, y: r.y + r.height / 2 };
			}, id);
		expect(box).toBeTruthy();
		await page.mouse.click(box!.x, box!.y);
		const suggestion = page.getByTitle('Replace with “claims”');
		await expect(suggestion).toBeVisible();
		await suggestion.click({ delay: 50 });

		await expect.poll(() => textOf(page, id)).toBe(after);
		expect(await history(page, 'undo')).toBe(true);
		await expect.poll(() => textOf(page, id)).toBe(before);
		expect(await history(page, 'redo')).toBe(true);
		await expect.poll(() => textOf(page, id)).toBe(after);
	});
}
