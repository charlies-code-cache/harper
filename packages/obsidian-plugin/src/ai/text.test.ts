import { expect, test } from 'vitest';
import {
	droppedNames,
	dropsProtectedText,
	isFinishedSentence,
	isNoiseSpan,
	sentenceAround,
	wordAt,
} from './text';

function sentence(text: string, needle: string): string {
	const at = text.indexOf(needle);
	const r = sentenceAround(text, at, at + needle.length);
	return text.slice(r.from, r.to);
}

/** [name, text, needle, expected sentence]. Mirrors `SENTENCE_CASES` in the desktop app's `ai/text.rs`. */
const SENTENCE_CASES: [string, string, string, string][] = [
	[
		'Brown v. Board',
		'First one. It explains why Brown v. Board reached it. Next.',
		'explains',
		'It explains why Brown v. Board reached it.',
	],
	[
		'titles',
		'Hi. Then Dr. Who met Mrs. Lee and Prof. Ng today. Bye.',
		'met',
		'Then Dr. Who met Mrs. Lee and Prof. Ng today.',
	],
	[
		'military and political titles',
		'Ok. Gen. Patton, Lt. Dan, Sen. Warren, Gov. Newsom, and Rep. Lee spoke. Done.',
		'spoke',
		'Gen. Patton, Lt. Dan, Sen. Warren, Gov. Newsom, and Rep. Lee spoke.',
	],
	[
		'e.g. before a capital',
		'Ok. Bands, e.g. The Beatles, sold well. Done.',
		'sold',
		'Bands, e.g. The Beatles, sold well.',
	],
	[
		'months',
		'Ok. It shipped Jan. 5 and again on Feb. 12 this year. Done.',
		'shipped',
		'It shipped Jan. 5 and again on Feb. 12 this year.',
	],
	[
		'company suffixes',
		'Ok. Acme Inc. Holdings and Foo Ltd. Group merged with Bar Co. Partners. Done.',
		'merged',
		'Acme Inc. Holdings and Foo Ltd. Group merged with Bar Co. Partners.',
	],
	[
		'company suffix ending a sentence',
		'She works at Acme Inc. The pay is good.',
		'pay',
		'The pay is good.',
	],
	[
		'citation abbreviations',
		'Ok. See ch. 4, pp. 10-12, and Smith (ed.) at approx. 30 sites in the dept. Office. Done.',
		'See',
		'See ch. 4, pp. 10-12, and Smith (ed.) at approx. 30 sites in the dept. Office.',
	],
	[
		'Ph.D.',
		'Ok. She earned a Ph.D. Degree in physics. Done.',
		'earned',
		'She earned a Ph.D. Degree in physics.',
	],
	[
		'a.m. and p.m.',
		'Ok. Doors open at 9 a.m. Pacific and close at 5 p.m. Eastern. Done.',
		'Doors',
		'Doors open at 9 a.m. Pacific and close at 5 p.m. Eastern.',
	],
	['p.m. ending a sentence', 'We met at 5 p.m. The talk ran long.', 'talk', 'The talk ran long.'],
	[
		'U.S. and U.K.',
		'Ok. The U.S. Army and the U.K. Parliament agreed. Done.',
		'Army',
		'The U.S. Army and the U.K. Parliament agreed.',
	],
	[
		'U.S. ending a sentence',
		'It was built in the U.S. The plant closed later.',
		'plant',
		'The plant closed later.',
	],
	[
		'U.S. ending a sentence, looking back',
		'It was built in the U.S. The plant closed later.',
		'built',
		'It was built in the U.S.',
	],
	[
		'long dotted acronyms',
		'Ok. The U.S.A. Team and N.A.S.A. Engineers won. Done.',
		'won',
		'The U.S.A. Team and N.A.S.A. Engineers won.',
	],
	[
		'middle initial',
		'Ok. John F. Kennedy spoke here. Done.',
		'spoke',
		'John F. Kennedy spoke here.',
	],
	[
		'several initials',
		'Ok. J. R. R. Tolkien wrote it. Done.',
		'wrote',
		'J. R. R. Tolkien wrote it.',
	],
	[
		'initial A is not the article',
		'Ok. J. A. Smith wrote it. Done.',
		'wrote',
		'J. A. Smith wrote it.',
	],
	[
		'initial ending a sentence',
		'He signed as Malcolm X. He left soon after.',
		'left',
		'He left soon after.',
	],
	[
		'numbered refs',
		'Ok. See No. 5, Fig. 3, and Vol. 2 for details. Done.',
		'details',
		'See No. 5, Fig. 3, and Vol. 2 for details.',
	],
	['no is still a word', 'I said no. The answer stands.', 'answer', 'The answer stands.'],
	[
		'decimals and versions',
		'Ok. Pi is 3.14 and v2.0 shipped in 2.5 days. Done.',
		'shipped',
		'Pi is 3.14 and v2.0 shipped in 2.5 days.',
	],
	['version at sentence end', 'Upgrade to v2.0. It is faster.', 'faster', 'It is faster.'],
	[
		'ellipsis before lowercase',
		'Ok. I waited... and then he came. Done.',
		'waited',
		'I waited... and then he came.',
	],
	[
		'unicode ellipsis before lowercase',
		'Ok. I waited\u2026 and then he came. Done.',
		'came',
		'I waited\u2026 and then he came.',
	],
	['ellipsis before a capital still splits', 'I waited... Then he came.', 'came', 'Then he came.'],
	[
		'unicode ellipsis before a capital splits',
		'I waited\u2026 Then he came.',
		'came',
		'Then he came.',
	],
	[
		'etc. ending a sentence',
		'We sold apples, pears, etc. The rest spoiled.',
		'rest',
		'The rest spoiled.',
	],
	[
		'et al. mid-sentence',
		'Ok. Smith et al. (2020) found it. Done.',
		'found',
		'Smith et al. (2020) found it.',
	],
	[
		'street vs saint',
		'Ok. St. Louis is on Main St. The river is near.',
		'Louis',
		'St. Louis is on Main St.',
	],
	['question and exclamation', 'Really?! Yes. Fine.', 'Yes', 'Yes.'],
];

for (const [name, text, needle, expected] of SENTENCE_CASES) {
	test(`sentenceAround: ${name}`, () => {
		expect(sentence(text, needle)).toBe(expected);
	});
}

test('sentenceAround skips list markers and keeps page refs', () => {
	expect(sentence('- She defends it (pp. 34-35). Next one.', 'defends')).toBe(
		'She defends it (pp. 34-35).',
	);
});

test('sentenceAround stops at line breaks', () => {
	expect(sentence('Title\nBody text here', 'Body')).toBe('Body text here');
});

test('sentenceAround stops at a range that already ends its sentence', () => {
	const text =
		'It helps (2017)" us understand connection. The original film takes place in 2019. Next.';
	const end = text.indexOf('connection.') + 'connection.'.length;
	const r = sentenceAround(text, 0, end);
	expect(text.slice(r.from, r.to)).toBe('It helps (2017)" us understand connection.');
});

function noise(paragraph: string, quote: string): boolean {
	const at = paragraph.indexOf(quote);
	return isNoiseSpan(paragraph, { from: at, to: at + quote.length });
}

test('isNoiseSpan skips outline labels, links, and citations', () => {
	expect(
		noise('- Circle back. Their bond matters because no one assigned it.', 'Circle back.'),
	).toBe(true);
	expect(noise('- Apply Senior. Senior reads the scene as tender.', 'Apply Senior')).toBe(true);
	expect(
		noise('- See [[Readwise/Articles/The Replicant|The Replicant]] for more.', 'The Replicant'),
	).toBe(true);
	expect(noise('She exists at the whims of technology (p. 37).', '(p. 37)')).toBe(true);
	expect(
		noise('- Circle back. Their bond matters because no one assigned it.', 'Their bond matters'),
	).toBe(false);
});

test('dropsProtectedText keeps citations and quoted phrases', () => {
	expect(
		dropsProtectedText(
			'regardless of how they were made (pp. 6–7)',
			'regardless of how they were made',
		),
	).toBe(true);
	expect(dropsProtectedText('in the "far off future" of 2019', 'in the future of 2019')).toBe(true);
	expect(dropsProtectedText('loosing his Joi', 'losing his Joi')).toBe(false);
});

test('droppedNames catches removed names but not sentence starts', () => {
	expect(droppedNames("in Ridley Scott's *Blade Runner*", 'in *Blade Runner*')).toEqual([
		'Ridley',
		'Scott',
	]);
	expect(droppedNames('and the broader. The original', 'and the broader. Original')).toEqual([]);
});

test('isFinishedSentence', () => {
	expect(isFinishedSentence('I went to the store.')).toBe(true);
	expect(isFinishedSentence('Did it work?"  ')).toBe(true);
	expect(isFinishedSentence('Here is the list:')).toBe(true);
	expect(isFinishedSentence('It was **really good.**')).toBe(true);
	expect(isFinishedSentence('I went to the sto')).toBe(false);
	expect(isFinishedSentence('I went to the store')).toBe(false);
	expect(isFinishedSentence('I talked to Dr.')).toBe(false);
	expect(isFinishedSentence('I went to the store, and')).toBe(false);
});

test('wordAt', () => {
	const text = "I don't knw what";
	expect(wordAt(text, 11)).toEqual({ from: 8, to: 11 });
	expect(wordAt(text, 10)).toEqual({ from: 8, to: 11 });
	expect(wordAt(text, 7)).toEqual({ from: 2, to: 7 });
	expect(wordAt(text, 12)).toBeNull();
	expect(wordAt(text, 0)).toBeNull();
	expect(wordAt('end.', 4)).toBeNull();
});
