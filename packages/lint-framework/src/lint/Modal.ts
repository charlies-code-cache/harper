import { h } from 'virtual-dom';
import { nonEditableAncestor } from './domUtils';
import { OBSIDIAN_THEME_CSS } from './LintCard';
import RenderBox, { isolateCss } from './RenderBox';

/** Obsidian's modal, with its theme variables resolved (default theme, light and dark). */
const MODAL_CSS = `
${OBSIDIAN_THEME_CSS}
:host {
 --modal-bg:#ffffff; --modal-muted:#5c5c5c; --modal-backdrop:rgba(220,220,220,0.4); --modal-focus:#bdbdbd;
 --modal-warning:#ec7500; --modal-hover:rgba(0,0,0,0.067);
 --modal-shadow:0 1.8px 7.3px rgba(0,0,0,0.07), 0 6.3px 24.7px rgba(0,0,0,0.114), 0 15px 30px rgba(0,0,0,0.1);
}
@media (prefers-color-scheme:dark) {
 :host {
  --modal-bg:#1c1c1c; --modal-muted:#b3b3b3; --modal-backdrop:rgba(10,10,10,0.4); --modal-focus:#555555;
  --modal-warning:#e9973f; --modal-hover:rgba(255,255,255,0.067);
  --modal-shadow:0 1.8px 7.3px rgba(0,0,0,0.07), 0 6.3px 24.7px rgba(0,0,0,0.114), 0 30px 90px rgba(0,0,0,0.2);
 }
}
${isolateCss('.modal-container')}
.modal-container, .modal-container * { box-sizing:border-box; }
.modal-container {
 position:fixed; inset:0; z-index:5002; display:flex; align-items:center; justify-content:center; pointer-events:auto;
 font-family:var(--harper-font); font-size:15px; font-weight:400; line-height:1.3; color:var(--harper-text); text-align:start;
}
.modal-bg { position:absolute; inset:0; background:var(--modal-backdrop); opacity:0.85; }
.modal {
 position:relative; display:flex; flex-direction:column; width:560px; max-width:80vw; max-height:85vh; padding:16px; overflow:auto;
 border:1px solid var(--harper-border); border-radius:24px; background:var(--modal-bg); box-shadow:var(--modal-shadow); outline:none;
}
@media (max-width:640px) { .modal { max-width:calc(100vw - 32px); } }
.modal-header { margin-bottom:0.75em; }
.modal-title { font-weight:600; }
.modal button {
 display:flex; align-items:center; justify-content:center; height:30px; margin:0; padding:4px 12px; border:0; border-radius:8px;
 background:var(--harper-button); color:var(--harper-text); font:inherit; font-size:13px; line-height:normal; box-shadow:none; outline:none;
}
.modal button.mod-cta { background:#a68af9; color:#ffffff; }
.modal button:focus-visible { box-shadow:0 0 0 3px var(--modal-focus); }
.modal button.modal-header-button { position:absolute; top:6px; right:6px; width:24px; height:24px; padding:4px; background:transparent; color:var(--modal-muted); }
.modal button.modal-header-button:hover { background:var(--modal-hover); color:var(--harper-text); }
.modal-header-button svg { width:16px; height:16px; opacity:0.85; }
.modal p { margin:1em 0; }
.modal .mod-warning { color:var(--modal-warning); }
.setting-item-name { font-size:13px; overflow-wrap:anywhere; }
.setting-item-description { padding-top:4px; font-size:12px; color:var(--modal-muted); overflow-wrap:anywhere; }
`;

const SVG = 'http://www.w3.org/2000/svg';

function div(className: string): HTMLDivElement {
	const el = document.createElement('div');
	el.className = className;
	return el;
}

function closeIcon(): SVGElement {
	const svg = document.createElementNS(SVG, 'svg');
	const attributes = { viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor' };
	for (const [name, value] of Object.entries(attributes)) svg.setAttribute(name, value);
	svg.setAttribute('stroke-width', '2');
	svg.setAttribute('stroke-linecap', 'round');
	for (const d of ['M18 6 6 18', 'm6 6 12 12']) {
		const path = document.createElementNS(SVG, 'path');
		path.setAttribute('d', d);
		svg.append(path);
	}
	return svg;
}

/**
 * Obsidian's `Modal` on a web page: a centered dialog over a dimmed page. Escape, the close button
 * and a click beside it close it; Tab stays inside. `onClose` is where the caller gives focus back.
 */
export default class Modal {
	public readonly contentEl = div('modal-content');
	private readonly titleEl = div('modal-title');
	private readonly modalEl = div('modal');
	private readonly renderBox = new RenderBox(() => nonEditableAncestor(document.body));
	private readonly css: string;
	private readonly onClose: () => void;

	constructor(css: string, onClose: () => void) {
		this.css = css;
		this.onClose = onClose;
	}

	public setTitle(title: string) {
		this.titleEl.textContent = title;
		this.modalEl.setAttribute('aria-label', title);
	}

	public open() {
		const host = this.renderBox.getShadowHost();
		host.popover = 'manual';
		Object.assign(host.style, {
			border: 'none',
			background: 'transparent',
			padding: '0',
			margin: '0',
		});
		// Through the render box, which also covers pages whose CSP blocks `<style>`.
		this.renderBox.render(h('style', {}, [MODAL_CSS + this.css]));

		const background = div('modal-bg');
		background.addEventListener('click', () => this.close());
		const close = document.createElement('button');
		close.type = 'button';
		close.className = 'modal-header-button';
		close.setAttribute('aria-label', 'Close');
		close.append(closeIcon());
		close.addEventListener('click', () => this.close());
		const header = div('modal-header');
		header.append(this.titleEl);
		this.modalEl.setAttribute('role', 'dialog');
		this.modalEl.setAttribute('aria-modal', 'true');
		this.modalEl.tabIndex = -1;
		this.modalEl.append(close, header, this.contentEl);
		const container = div('modal-container');
		container.append(background, this.modalEl);
		host.shadowRoot?.append(container);

		host.showPopover();
		window.addEventListener('keydown', this.onKeyDown, true);
		(this.contentEl.querySelector('button') ?? this.modalEl).focus();
	}

	/** Keep focus in the dialog after its content was replaced. */
	public focus() {
		this.modalEl.focus();
	}

	public close() {
		const host = this.renderBox.getShadowHost();
		window.removeEventListener('keydown', this.onKeyDown, true);
		host.remove();
		this.onClose();
	}

	private onKeyDown = (event: KeyboardEvent) => {
		if (event.key === 'Escape') {
			event.preventDefault();
			event.stopImmediatePropagation();
			this.close();
			return;
		}
		// Enter and Space still press the focused button; the page's own shortcuts stay out of it.
		event.stopImmediatePropagation();
		if (event.key !== 'Tab') return;
		event.preventDefault();
		const buttons = [...this.modalEl.querySelectorAll('button')];
		const active = this.renderBox.getShadowHost().shadowRoot?.activeElement;
		const at = buttons.indexOf(active as HTMLButtonElement);
		const step = event.shiftKey ? -1 : 1;
		// From the dialog itself, Tab starts at the content rather than the close button.
		const next = at < 0 ? (event.shiftKey ? 0 : 1) : at + step;
		buttons[(next + buttons.length) % buttons.length]?.focus();
	};
}
