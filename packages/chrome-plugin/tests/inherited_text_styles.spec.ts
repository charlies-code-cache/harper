import type { Page } from '@playwright/test';
import { expect, test } from './fixtures';
import { clickHarperHighlight, getHarperHighlights, replaceEditorContent } from './testUtils';

const TEXT = 'This is an test of the checker.';

/** Where "an" is drawn in a 600px wide textarea, measured with canvas rather than the mirror. */
async function expectedLeft(page: Page, id: string) {
	return await page.locator(`#${id}`).evaluate((el, text) => {
		const field = el as HTMLTextAreaElement;
		const style = getComputedStyle(field);
		const context = document.createElement('canvas').getContext('2d')!;
		context.font = `${style.fontSize} ${style.fontFamily}`;
		const before = context.measureText(text.slice(0, text.indexOf('an '))).width;
		const padding = Number.parseFloat(style.paddingLeft) + Number.parseFloat(style.paddingRight);
		const free = field.clientWidth - padding - context.measureText(text).width;
		const start = style.textAlign === 'center' ? free / 2 : 0;
		const left = field.getBoundingClientRect().left + field.clientLeft;
		return left + Number.parseFloat(style.paddingLeft) + start + before;
	}, TEXT);
}

for (const id of ['plain', 'centered']) {
	test(`Positions highlights in a ${id} textarea when the page styles its text.`, async ({
		page,
	}) => {
		await page.goto('http://localhost:8081/inherited_text_styles.html');
		const editor = page.locator(`#${id}`);
		await replaceEditorContent(editor, TEXT);

		const highlights = getHarperHighlights(page);
		await expect(highlights).toHaveCount(1, { timeout: 24000 });

		const box = (await highlights.first().boundingBox())!;
		const editorBox = (await editor.boundingBox())!;
		expect(Math.abs(box.x - (await expectedLeft(page, id)))).toBeLessThan(2);
		expect(box.y).toBeGreaterThanOrEqual(editorBox.y);
		expect(box.y).toBeLessThan(editorBox.y + 20);
	});
}

test('Moves the highlight along when the page restyles a textarea after linting.', async ({
	page,
}) => {
	await page.goto('http://localhost:8081/inherited_text_styles.html');
	const editor = page.locator('#plain');
	await replaceEditorContent(editor, TEXT);

	const highlights = getHarperHighlights(page);
	await expect(highlights).toHaveCount(1, { timeout: 24000 });

	for (const style of ['font-size: 24px', 'text-align: center', '']) {
		await editor.evaluate((el, css) => el.setAttribute('style', css), style);
		const left = await expectedLeft(page, 'plain');
		await expect
			.poll(async () => Math.abs((await highlights.first().boundingBox())!.x - left))
			.toBeLessThan(2);
	}
});

test("Keeps the page's text styles out of the card and the launcher.", async ({ page }) => {
	await page.goto('http://localhost:8081/inherited_text_styles.html');
	await replaceEditorContent(page.locator('#plain'), TEXT);
	await expect(getHarperHighlights(page)).toHaveCount(1, { timeout: 24000 });

	const plain = {
		'letter-spacing': 'normal',
		'word-spacing': '0px',
		'text-indent': '0px',
		'text-transform': 'none',
		'font-style': 'normal',
	};
	const launcher = page.locator('.harper-launcher');
	for (const [name, value] of Object.entries(plain)) await expect(launcher).toHaveCSS(name, value);

	expect(await clickHarperHighlight(page, 'an')).toBe(true);
	const row = page.locator('.harper-card .hp-row').first();
	for (const [name, value] of Object.entries(plain)) await expect(row).toHaveCSS(name, value);
});
