import { expect, test } from './fixtures';
import {
	assertHarperHighlightBoxes,
	assertLocatorIsFocused,
	clickHarperHighlight,
	getBackground,
	getHarperHighlights,
	getTextarea,
	replaceEditorContent,
	testBasicSuggestion,
	testCanBlockRuleSuggestion,
	testCanIgnoreSuggestion,
	testMultipleSuggestionsAndUndo,
} from './testUtils';

const TEST_PAGE_URL = 'http://localhost:8081/simple_textarea.html';

testBasicSuggestion(TEST_PAGE_URL, getTextarea);
testCanIgnoreSuggestion(TEST_PAGE_URL, getTextarea);
testCanBlockRuleSuggestion(TEST_PAGE_URL, getTextarea);
testMultipleSuggestionsAndUndo(TEST_PAGE_URL, getTextarea);

test('Keeps the textarea typable after opening a suggestion with a click', async ({ page }) => {
	await page.goto(TEST_PAGE_URL);

	const editor = getTextarea(page);
	await replaceEditorContent(editor, 'This word is misspellled.');

	expect(await clickHarperHighlight(page)).toBe(true);
	await page.locator('.harper-card').waitFor({ state: 'visible' });
	await assertLocatorIsFocused(page, editor);

	const valueBeforeDelete = await editor.inputValue();
	await page.keyboard.press('Delete');
	expect(await editor.inputValue()).not.toBe(valueBeforeDelete);
});

test('Opens and applies suggestions with the Obsidian-style keyboard commands', async ({
	browserName,
	context,
	page,
}) => {
	test.skip(
		browserName === 'firefox',
		'Firefox MV3 background context is not exposed reliably in playwright-webextext.',
	);
	const background = await getBackground(context);
	await background.evaluate(() =>
		chrome.storage.local.set({
			commandHotkeys: {
				next: { modifiers: ['Alt'], key: 'N' },
				apply1: { modifiers: ['Alt'], key: '1' },
				dismiss: { modifiers: ['Alt'], key: 'D' },
			},
		}),
	);
	await page.goto(TEST_PAGE_URL);

	const editor = getTextarea(page);
	await replaceEditorContent(editor, 'This is an test.');
	await page.locator('#harper-highlight').waitFor({ state: 'visible' });

	await page.keyboard.press('Alt+KeyN');
	await page.locator('.harper-card').waitFor({ state: 'visible' });
	await assertLocatorIsFocused(page, editor);

	await page.keyboard.press('Alt+KeyD');
	await page.locator('.harper-card').waitFor({ state: 'hidden' });

	await page.keyboard.press('Alt+KeyN');
	await page.locator('.harper-card').waitFor({ state: 'visible' });
	await page.keyboard.press('Alt+Digit1');
	await expect(editor).toHaveValue('This is a test.');
});

test('Opens suggestions after hovering a highlight and closes them on leaving', async ({
	page,
}) => {
	await page.goto(TEST_PAGE_URL);

	const editor = getTextarea(page);
	await replaceEditorContent(editor, 'This is an test.');
	const highlight = page.locator('#harper-highlight').first();
	await highlight.waitFor({ state: 'visible' });
	const box = (await highlight.boundingBox())!;

	await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
	await page.locator('.harper-card').waitFor({ state: 'visible' });
	await expect(page.locator('.harper-card')).toContainText('Dismiss');

	await page.mouse.move(box.x + box.width / 2, box.y + 300);
	await page.locator('.harper-card').waitFor({ state: 'hidden' });
});

test('Dismisses a click-opened popup when clicking outside its highlight', async ({ page }) => {
	await page.goto(TEST_PAGE_URL);

	const editor = getTextarea(page);
	await replaceEditorContent(editor, 'This word is misspellled.');

	expect(await clickHarperHighlight(page)).toBe(true);
	await page.locator('.harper-card').waitFor({ state: 'visible' });

	await editor.click({ position: { x: 2, y: 2 } });

	await page.locator('.harper-card').waitFor({ state: 'hidden' });
	await assertLocatorIsFocused(page, editor);
});

test('Wraps correctly', async ({ page }, testInfo) => {
	await page.goto(TEST_PAGE_URL);

	const editor = getTextarea(page);
	await replaceEditorContent(
		editor,
		'This is a test of the Harper grammar checker, specifically   if \nit is wrapped around a line weirdl y',
	);

	await page.waitForTimeout(6000);

	if (testInfo.project.name == 'chromium') {
		await assertHarperHighlightBoxes(page, [
			[
				{
					x: 196.52084350585938,
					y: 48.66666793823242,
					width: 39.96875,
					height: 21.322917938232422,
				},
				{
					x: 236.5,
					y: 48.66666793823242,
					width: 6.6666717529296875,
					height: 21.322917938232422,
				},
				{
					x: 10,
					y: 68,
					width: 6.666667938232422,
					height: 21.333335876464844,
				},
				{
					x: 203.17709350585938,
					y: 29.33333396911621,
					width: 20,
					height: 21.33333396911621,
				},
			],
			[
				{ x: 234.671875, y: 40, width: 48.15625, height: 17 },
				{ x: 282.828125, y: 40, width: 8.03125, height: 17 },
				{ x: 10, y: 55, width: 8.03125, height: 17 },
				{ x: 242.6875, y: 25, width: 24.09375, height: 17 },
			],
		]);
	} else {
		await assertHarperHighlightBoxes(page, [
			[
				{ x: 178, y: 28, width: 48, height: 20 },
				{ x: 358, y: 10, width: 18, height: 20 },
			],
			[
				{ x: 10, y: 70, width: 57.73333740234375, height: 17 },
				{
					x: 219.28334045410156,
					y: 25,
					width: 21.649993896484375,
					height: 17,
				},
			],
		]);
	}
});

test('Scrolls correctly', async ({ page }) => {
	await page.goto(TEST_PAGE_URL);

	const editor = getTextarea(page);
	await replaceEditorContent(
		editor,
		'This is a test of the the Harper grammar checker, specifically if \n\n\n\n\n\n\n\n\n\n\n\n\nIt scrolls beyo nd the height of the buffer.',
	);

	await page.waitForTimeout(6000);

	await assertHarperHighlightBoxes(page, [
		[{ height: 19, width: 56, x: 97.953125, y: 63 }],
		[{ x: 76, y: 86, width: 42, height: 20 }],
	]);
});

test('Holds back only the word being typed, not the one after the caret', async ({ page }) => {
	await page.goto(TEST_PAGE_URL);
	const editor = getTextarea(page);
	await replaceEditorContent(editor, 'This is an test');
	await expect(getHarperHighlights(page)).toHaveCount(1, { timeout: 30000 });

	await editor.evaluate((el: HTMLTextAreaElement) => {
		el.setSelectionRange('This is '.length, 'This is '.length);
	});
	await editor.pressSequentially('really ');
	// The word at the caret would stay hidden for 3 seconds.
	await expect(getHarperHighlights(page)).toHaveCount(1, { timeout: 2000 });

	await editor.evaluate((el: HTMLTextAreaElement) => {
		el.setSelectionRange('This is really an'.length, 'This is really an'.length);
	});
	await editor.press('Backspace');
	await editor.pressSequentially('n');
	await page.waitForTimeout(1000);
	await expect(getHarperHighlights(page)).toHaveCount(0, { timeout: 1 });
	await expect(getHarperHighlights(page)).toHaveCount(1, { timeout: 10000 });
});

test.describe('textarea lint delay', () => {
	test.skip(
		({ browserName }) => browserName === 'firefox',
		'Firefox MV3 background context is not exposed reliably in playwright-webextext.',
	);

	test('Remaps textarea highlights during lint delay when typing before a lint', async ({
		page,
		context,
	}) => {
		const background = await getBackground(context);
		await background.evaluate(async () => {
			await chrome.storage.local.set({ delay: 10000 });
		});

		await page.goto(TEST_PAGE_URL);

		const editor = getTextarea(page);
		await replaceEditorContent(editor, 'This is an test');

		const highlight = getHarperHighlights(page).first();
		await highlight.waitFor({ state: 'visible' });
		const before = await highlight.boundingBox();
		expect(before).not.toBeNull();

		await editor.evaluate((el: HTMLTextAreaElement) => {
			el.setSelectionRange('This is '.length, 'This is '.length);
			el.focus();
		});
		await editor.pressSequentially('really ');

		await expect
			.poll(async () => (await highlight.boundingBox())?.x ?? null, { timeout: 2000 })
			.toBeGreaterThan((before?.x ?? 0) + 35);
	});

	test('Hides stale textarea highlights during lint delay when editing inside a lint', async ({
		page,
		context,
	}) => {
		const background = await getBackground(context);
		await background.evaluate(async () => {
			await chrome.storage.local.set({ delay: 10000 });
		});

		await page.goto(TEST_PAGE_URL);

		const editor = getTextarea(page);
		await replaceEditorContent(editor, 'This is an test');

		const highlights = getHarperHighlights(page);
		await highlights.first().waitFor({ state: 'visible' });

		await editor.evaluate((el: HTMLTextAreaElement) => {
			el.setSelectionRange('This is a'.length, 'This is a'.length);
			el.focus();
		});
		await editor.pressSequentially('x');

		await expect.poll(async () => await highlights.count(), { timeout: 2000 }).toBe(0);
	});
});

test('Can dismiss with escape key', async ({ page }) => {
	test.slow();
	await page.goto(TEST_PAGE_URL);

	const editor = getTextarea(page);
	await replaceEditorContent(editor, 'This is an test.');

	await page.waitForTimeout(1000);

	await clickHarperHighlight(page);

	await page.locator('.harper-card').waitFor({ state: 'visible' });

	await page.keyboard.press('Escape');

	await page.locator('.harper-card').waitFor({ state: 'hidden' });

	await assertLocatorIsFocused(page, editor);
});
