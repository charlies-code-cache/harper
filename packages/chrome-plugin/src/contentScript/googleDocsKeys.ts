/**
 * Google Docs types into a hidden, same-origin iframe, so key presses never reach the page's
 * listeners. Re-dispatch shortcut keys (anything with Ctrl, Alt or Cmd, and Escape) on the page so
 * Harper's keyboard commands and Escape work while typing, and swallow the original key when
 * Harper handled it so Docs does not also act on it.
 */
export function relayGoogleDocsKeys(): void {
	let frame: Element | null = null;
	try {
		frame = window.frameElement;
	} catch {
		return;
	}
	if (!frame?.classList.contains('docs-texteventtarget-iframe')) return;

	const parentDocument = window.parent.document;
	window.addEventListener(
		'keydown',
		(event) => {
			if (!event.ctrlKey && !event.altKey && !event.metaKey && event.key !== 'Escape') return;
			const relayed = new KeyboardEvent('keydown', {
				key: event.key,
				code: event.code,
				ctrlKey: event.ctrlKey,
				altKey: event.altKey,
				shiftKey: event.shiftKey,
				metaKey: event.metaKey,
				repeat: event.repeat,
				bubbles: true,
				cancelable: true,
				composed: true,
			});
			// Dispatched on the document, the event also reaches window listeners.
			if (!parentDocument.dispatchEvent(relayed)) {
				event.preventDefault();
				event.stopImmediatePropagation();
			}
		},
		{ capture: true },
	);
}
