import type { VNode } from 'virtual-dom';
import createElement from 'virtual-dom/create-element';
import diff from 'virtual-dom/diff';
import patch from 'virtual-dom/patch';
import { adoptedSheets, constructedSheet, isStyleBlocked, setAdoptedSheets } from './cspStyles';
import { cssZoom } from './domUtils';

type ParentResolver = () => Node;

type RenderBoxOptions = {
	/**
	 * Undo the CSS `zoom` the host inherits, so lengths inside the box are viewport pixels, as
	 * lint boxes are, and the UI keeps its own size on pages that zoom `<html>` or `<body>`.
	 */
	viewportPixels?: boolean;
};

/** The id of the invisible `position: fixed` marker used by `RenderBox.measureFixedFrame`. */
export const FIXED_FRAME_MARKER_ID = 'harper-fixed-frame';

/** The on-screen origin and scale of `position: fixed` content inside a render box. */
export type FixedFrame = { x: number; y: number; scaleX: number; scaleY: number };

/**
 * A shadow root keeps the page's rules out, but inherited properties (`letter-spacing`,
 * `text-transform`, `font-style`, ...) still come in through the host. Put this rule before the
 * other rules of a root element in a render box; `all` does not cover `direction`.
 * `pointer-events` stays inherited because the hosts use it to let clicks through.
 */
export function isolateCss(selector: string): string {
	return `${selector} { all:initial; direction:ltr; display:block; pointer-events:inherit; }`;
}

/** Wraps `virtual-dom` to create a box that is unaffected by the style of the rest of the page. */
export default class RenderBox {
	/** The node we reattach into if a host is removed by editor-managed DOM updates. */
	private parentResolver: ParentResolver;
	/** The element our virtual DOM is attached to. */
	private virtualRoot: Element | undefined;
	/** The current state of the virtual DOM */
	private virtualTree: VNode | undefined;
	/** The shadow DOM the `virtualRoot` is attached to. */
	private shadowHost: HTMLElement;
	private readonly viewportPixels: boolean;

	constructor(parent: Node | ParentResolver, options: RenderBoxOptions = {}) {
		this.parentResolver = typeof parent === 'function' ? parent : () => parent;
		this.viewportPixels = options.viewportPixels ?? false;
		this.shadowHost = document.createElement('harper-render-box');
		this.parentResolver().appendChild(this.shadowHost);
	}

	/** Render to the box. */
	public render(node: VNode) {
		// Follow the resolver, e.g. into a modal dialog opened after the host was attached.
		const parent = this.parentResolver();
		if (!this.shadowHost.isConnected || this.shadowHost.parentNode !== parent) {
			parent.appendChild(this.shadowHost);
		}
		if (this.viewportPixels) this.unzoomHost(parent);

		if (!this.virtualRoot || !this.virtualTree) {
			this.virtualRoot = createElement(node);
			this.getShadowRoot().appendChild(this.virtualRoot);
		} else {
			const patches = diff(this.virtualTree, node);
			this.virtualRoot = patch(this.virtualRoot, patches);
		}
		this.virtualTree = node;
		this.adoptBlockedStyles();
	}

	private unzoomHost(parent: Node) {
		const zoom = cssZoom(parent);
		const style = this.shadowHost.style;
		if (Math.abs(zoom - 1) < 0.001) {
			if (style.getPropertyValue('zoom') !== '') style.removeProperty('zoom');
		} else {
			const wanted = String(1 / zoom);
			if (style.getPropertyValue('zoom') !== wanted) style.setProperty('zoom', wanted, 'important');
		}
	}

	/**
	 * Apply the CSS of `<style>` elements the page's Content Security Policy blocked as constructed
	 * stylesheets. The shadow root is ours, so its adopted sheets always mirror the blocked styles.
	 */
	private adoptBlockedStyles() {
		const root = this.getShadowRoot();
		const wanted: CSSStyleSheet[] = [];

		for (const style of root.querySelectorAll('style')) {
			if (!isStyleBlocked(style)) continue;
			const sheet = constructedSheet(style.textContent ?? '');
			if (sheet != null) wanted.push(sheet);
		}

		const current = adoptedSheets(root);
		if (current.length === wanted.length && current.every((sheet, i) => sheet === wanted[i])) {
			return;
		}

		setAdoptedSheets(root, wanted);
	}

	/**
	 * Measure where the rendered frame marker (see `FIXED_FRAME_MARKER_ID`), a `position: fixed`
	 * element placed at (0, 0) and 100px wide, actually lands on screen and how much it is
	 * scaled. Ancestors with CSS `zoom`, `transform`, `scale` and similar properties change
	 * both, so highlights have to be mapped through this frame. Returns `null` before the
	 * marker has been rendered.
	 */
	public measureFixedFrame(): FixedFrame | null {
		const marker = this.shadowHost.shadowRoot?.getElementById(FIXED_FRAME_MARKER_ID);
		if (marker == null || !marker.isConnected) {
			return null;
		}

		const rect = marker.getBoundingClientRect();

		return {
			x: rect.x,
			y: rect.y,
			scaleX: rect.width > 0 ? rect.width / 100 : 1,
			scaleY: rect.height > 0 ? rect.height / 100 : 1,
		};
	}

	private getShadowRoot(): ShadowRoot {
		return this.shadowHost.shadowRoot ?? this.shadowHost.attachShadow({ mode: 'open' });
	}

	/** Remove the box from the DOM. */
	public remove() {
		try {
			this.shadowHost.outerHTML = this.shadowHost.outerHTML;
		} catch (e) {
			console.error(e);
		}
		this.virtualRoot = undefined;
		this.virtualTree = undefined;
	}

	public getShadowHost(): HTMLElement {
		return this.shadowHost;
	}
}
