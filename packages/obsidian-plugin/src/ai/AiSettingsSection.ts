import { Notice, Setting } from 'obsidian';
import type State from '../State';
import type { Settings } from '../State';
import { parseExtraJson } from './openrouter';
import { type AiSettings, withAiDefaults } from './settings';

/** Renders the "Harper Plus AI" block at the top of the settings tab. */
export function renderAiSettings(containerEl: HTMLElement, state: State, settings: Settings) {
	const ai = withAiDefaults(settings.ai);
	const engine = state.getAiEngine();

	const save = async (patch: Partial<AiSettings>) => {
		Object.assign(ai, patch);
		settings.ai = withAiDefaults(ai);
		await state.initializeFromSettings(settings);
	};

	new Setting(containerEl)
		.setName('Harper Plus AI')
		.setHeading()
		.setDesc(
			'Writing help from a local Ollama model or a hosted model through OpenRouter: rewrites, clarity, tone, and word choice.',
		);

	new Setting(containerEl)
		.setName('Enable AI features')
		.setDesc('Master switch for everything in this section.')
		.addToggle((t) => t.setValue(ai.enabled).onChange((v) => save({ enabled: v })));

	const modelBox = containerEl.createDiv();

	new Setting(containerEl)
		.setName('Test the model')
		.addButton((b) => b.setButtonText('Test').onClick(() => runTest()));

	const runTest = () => {
		if (engine == null) return;
		const started = Date.now();
		const sample =
			'In my opinion I think that the meeting that we had was kind of not very productive.';
		new Notice('Harper Plus: asking the model for a test rewrite...');
		const { key, status: first } = engine.requestRewrites(
			sample,
			'',
			{ kind: 'fix', problem: 'This sentence is wordy.' },
			'hover',
		);
		const report = () => {
			const s = engine.peek<string[]>(key);
			if (s?.state === 'ready') {
				const cost =
					ai.provider === 'openrouter' && engine.lastCost != null
						? `, $${engine.lastCost.toFixed(6)}`
						: '';
				new Notice(
					`Harper Plus works (${((Date.now() - started) / 1000).toFixed(1)}s${cost}):\n${s.value[0]}`,
					10000,
				);
			} else if (s?.state === 'error') {
				new Notice(`Harper Plus test failed: ${s.message}`, 10000);
			}
		};
		if (first.state !== 'pending') report();
		else {
			const off = engine.subscribe(key, () => {
				off();
				report();
			});
		}
	};

	const renderModelBox = () => {
		modelBox.empty();
		new Setting(modelBox)
			.setName('Provider')
			.setDesc(
				ai.provider === 'openrouter'
					? 'OpenRouter: text you check is sent to the chosen model provider.'
					: 'Ollama: everything stays on this computer.',
			)
			.addDropdown((d) =>
				d
					.addOption('ollama', 'Ollama (local)')
					.addOption('openrouter', 'OpenRouter (cloud)')
					.setValue(ai.provider)
					.onChange(async (v) => {
						await save({ provider: v as AiSettings['provider'] });
						renderModelBox();
					}),
			);
		if (ai.provider === 'openrouter') renderOpenRouter(modelBox);
		else renderOllama(modelBox);
	};

	const renderOllama = (box: HTMLElement) => {
		let modelDropdownEl: HTMLSelectElement | null = null;
		const status = box.createDiv({ cls: 'setting-item-description harper-plus-ai-status' });
		status.style.margin = '0 0 8px 0';

		const refreshModels = async (url: string) => {
			if (engine == null || modelDropdownEl == null) return;
			status.setText('Checking Ollama...');
			try {
				const models = await engine.listModels(url);
				const select = modelDropdownEl;
				select.empty();
				const names = models.includes(ai.model) || ai.model === '' ? models : [ai.model, ...models];
				for (const name of names) {
					const opt = select.createEl('option', { text: name, value: name });
					if (name === ai.model) opt.selected = true;
				}
				status.setText(
					models.length > 0
						? `Connected to Ollama. ${models.length} model${models.length === 1 ? '' : 's'} installed.`
						: 'Connected, but no models are installed. Run "ollama pull gemma3:12b".',
				);
			} catch (e) {
				status.setText(`Could not reach Ollama at ${url}: ${e instanceof Error ? e.message : e}`);
			}
		};

		new Setting(box)
			.setName('Ollama URL')
			.setDesc('Where the local Ollama server listens.')
			.addText((text) => {
				text.setPlaceholder('http://localhost:11434').setValue(ai.ollamaUrl);
				text.inputEl.addEventListener('change', async () => {
					await save({ ollamaUrl: text.getValue().trim() || 'http://localhost:11434' });
					await refreshModels(ai.ollamaUrl);
				});
			});

		new Setting(box)
			.setName('Model')
			.setDesc('Installed Ollama models. Smaller models answer faster.')
			.addDropdown((dropdown) => {
				modelDropdownEl = dropdown.selectEl;
				dropdown.addOption(ai.model, ai.model).setValue(ai.model);
				dropdown.onChange((v) => save({ model: v }));
			})
			.addExtraButton((b) =>
				b
					.setIcon('refresh-cw')
					.setTooltip('Refresh model list')
					.onClick(() => refreshModels(ai.ollamaUrl)),
			);
		box.appendChild(status);
		void refreshModels(ai.ollamaUrl);
	};

	const renderOpenRouter = (box: HTMLElement) => {
		new Setting(box)
			.setName('OpenRouter API key')
			.setDesc("From openrouter.ai/settings/keys. Stored in this plugin's data.json.")
			.addText((text) => {
				text.inputEl.type = 'password';
				text.setPlaceholder('sk-or-...').setValue(ai.openrouterApiKey);
				text.inputEl.addEventListener('change', () =>
					save({ openrouterApiKey: text.getValue().trim() }),
				);
			});

		const listId = `harper-plus-or-models-${Math.random().toString(36).slice(2)}`;
		const datalist = box.createEl('datalist', { attr: { id: listId } });
		let labels = new Map<string, string>();
		const modelSetting = new Setting(box).setName('Model');
		const describe = () =>
			modelSetting.setDesc(
				labels.get(ai.openrouterModel) ??
					'Any OpenRouter model slug. The list shows models with structured output (and a ZDR endpoint when ZDR is on).',
			);
		const refresh = async () => {
			if (engine == null) return;
			try {
				const models = await engine.listOpenRouterModels();
				labels = new Map(models.map((m) => [m.id, m.label]));
				datalist.empty();
				for (const m of models) datalist.createEl('option', { value: m.id, text: m.label });
				describe();
			} catch (e) {
				modelSetting.setDesc(
					`Could not load the model list: ${e instanceof Error ? e.message : e}`,
				);
			}
		};
		modelSetting
			.addText((text) => {
				text.inputEl.setAttr('list', listId);
				text.inputEl.style.width = '22em';
				text.setPlaceholder('anthropic/claude-haiku-5.5').setValue(ai.openrouterModel);
				text.inputEl.addEventListener('change', async () => {
					await save({ openrouterModel: text.getValue().trim() });
					describe();
				});
			})
			.addExtraButton((b) =>
				b.setIcon('refresh-cw').setTooltip('Refresh model list').onClick(refresh),
			);

		new Setting(box)
			.setName('Zero data retention only')
			.setDesc('Route only to endpoints that do not store prompts (provider.zdr).')
			.addToggle((t) =>
				t.setValue(ai.openrouterZdr).onChange(async (v) => {
					await save({ openrouterZdr: v });
					void refresh();
				}),
			);

		new Setting(box)
			.setName('Deny data collection')
			.setDesc(
				'Skip providers that may train on or store prompts (provider.data_collection = deny).',
			)
			.addToggle((t) =>
				t
					.setValue(ai.openrouterDenyDataCollection)
					.onChange((v) => save({ openrouterDenyDataCollection: v })),
			);

		new Setting(box)
			.setName('Sort providers by')
			.setDesc('Price picks the cheapest endpoint; throughput or latency favor speed.')
			.addDropdown((d) =>
				d
					.addOption('', 'OpenRouter default')
					.addOption('price', 'Price')
					.addOption('throughput', 'Throughput')
					.addOption('latency', 'Latency')
					.setValue(ai.openrouterSort)
					.onChange((v) => save({ openrouterSort: v as AiSettings['openrouterSort'] })),
			);

		new Setting(box)
			.setName('Reasoning')
			.setDesc(
				'For thinking models. None is fastest and cheapest; reasoning tokens are billed as output.',
			)
			.addDropdown((d) =>
				d
					.addOption('none', 'None')
					.addOption('minimal', 'Minimal')
					.addOption('low', 'Low')
					.addOption('default', 'Model default')
					.setValue(ai.openrouterReasoning)
					.onChange((v) => save({ openrouterReasoning: v as AiSettings['openrouterReasoning'] })),
			);

		const slugField = (
			name: string,
			desc: string,
			key: 'openrouterOrder' | 'openrouterOnly' | 'openrouterIgnore',
		) =>
			new Setting(box)
				.setName(name)
				.setDesc(desc)
				.addText((text) => {
					text.setPlaceholder('e.g. google-vertex, amazon-bedrock').setValue(ai[key]);
					text.inputEl.addEventListener('change', () => save({ [key]: text.getValue().trim() }));
				});
		slugField(
			'Preferred providers',
			'Comma-separated provider slugs to try first (provider.order).',
			'openrouterOrder',
		);
		slugField(
			'Only these providers',
			'Comma-separated allowlist (provider.only). Empty allows all.',
			'openrouterOnly',
		);
		slugField(
			'Never these providers',
			'Comma-separated blocklist (provider.ignore).',
			'openrouterIgnore',
		);

		new Setting(box)
			.setName('Allow fallbacks')
			.setDesc(
				'If the preferred providers fail, let OpenRouter try others that still match the filters above.',
			)
			.addToggle((t) =>
				t
					.setValue(ai.openrouterAllowFallbacks)
					.onChange((v) => save({ openrouterAllowFallbacks: v })),
			);

		new Setting(box)
			.setName('Require parameter support')
			.setDesc(
				'Only use providers that honor every parameter sent, including structured JSON output.',
			)
			.addToggle((t) =>
				t
					.setValue(ai.openrouterRequireParameters)
					.onChange((v) => save({ openrouterRequireParameters: v })),
			);

		const extra = new Setting(box)
			.setName('Extra request JSON')
			.setDesc(
				'Advanced: merged into every request body, e.g. {"provider": {"max_price": {"completion": 1}}}.',
			);
		extra.addTextArea((ta) => {
			ta.setPlaceholder('{}').setValue(ai.openrouterExtraJson);
			ta.inputEl.rows = 3;
			ta.inputEl.addEventListener('change', async () => {
				const raw = ta.getValue();
				try {
					parseExtraJson(raw);
				} catch (e) {
					new Notice(`Harper Plus: ${e instanceof Error ? e.message : e}`);
					return;
				}
				await save({ openrouterExtraJson: raw });
			});
		});

		if (engine != null && engine.sessionCost > 0) {
			box.createDiv({
				cls: 'setting-item-description',
				text: `OpenRouter spend since Obsidian started: $${engine.sessionCost.toFixed(4)}`,
			});
		}
		void refresh();
	};

	renderModelBox();

	new Setting(containerEl)
		.setName('When to generate rewrites')
		.setDesc(
			'On hover: only when a popup opens, then cached. Background: for every flag as you write, so popups open instantly but the model works more.',
		)
		.addDropdown((d) =>
			d
				.addOption('hover', 'On hover')
				.addOption('prefetch', 'Background prefetch')
				.setValue(ai.timing)
				.onChange((v) => save({ timing: v as AiSettings['timing'] })),
		);

	new Setting(containerEl)
		.setName('Pause background AI on battery')
		.setDesc(
			'When the laptop is unplugged, skip paragraph scans, rewrite prefetching, and automatic tone checks. Opening a popup or running a command still uses the AI.',
		)
		.addToggle((t) => t.setValue(ai.pauseOnBattery).onChange((v) => save({ pauseOnBattery: v })));

	new Setting(containerEl)
		.setName('Rewrites on Harper suggestions')
		.setDesc('Show AI rewrites under Harper popups, like Grammarly.')
		.addToggle((t) => t.setValue(ai.rewrites).onChange((v) => save({ rewrites: v })))
		.addDropdown((d) =>
			d
				.addOption('sentence', 'Sentence-level flags only')
				.addOption('all', 'All flags except spelling')
				.setValue(ai.rewriteScope)
				.onChange((v) => save({ rewriteScope: v as AiSettings['rewriteScope'] })),
		);

	new Setting(containerEl)
		.setName('Clarity and conciseness')
		.setDesc('Let the AI flag wordy or unclear sentences that Harper misses.')
		.addToggle((t) => t.setValue(ai.clarity).onChange((v) => save({ clarity: v })));

	new Setting(containerEl)
		.setName('Word choice and fluency')
		.setDesc('Let the AI flag weak or imprecise words and awkward phrasing.')
		.addToggle((t) => t.setValue(ai.wordChoice).onChange((v) => save({ wordChoice: v })));

	new Setting(containerEl)
		.setName('Tone detection')
		.setDesc('Show the tone of the open note in the status bar.')
		.addToggle((t) => t.setValue(ai.toneDetection).onChange((v) => save({ toneDetection: v })));

	new Setting(containerEl)
		.setName('Tone rewrites')
		.setDesc(
			'Show tone buttons (formal, casual, confident, friendly, concise) in popups and enable the rewrite commands.',
		)
		.addToggle((t) => t.setValue(ai.toneRewrites).onChange((v) => save({ toneRewrites: v })));

	new Setting(containerEl).setName('Number of rewrites').addSlider((s) =>
		s
			.setLimits(1, 3, 1)
			.setDynamicTooltip()
			.setValue(ai.rewriteCount)
			.onChange((v) => save({ rewriteCount: v })),
	);

	new Setting(containerEl)
		.setName('Creativity')
		.setDesc('Model temperature. Lower is more literal, higher is more varied.')
		.addSlider((s) =>
			s
				.setLimits(0, 1, 0.1)
				.setDynamicTooltip()
				.setValue(ai.temperature)
				.onChange((v) => save({ temperature: v })),
		);

	new Setting(containerEl)
		.setName('Scan delay')
		.setDesc('How long (ms) a paragraph must sit unchanged before the AI scans it.')
		.addSlider((s) =>
			s
				.setLimits(500, 10000, 250)
				.setDynamicTooltip()
				.setValue(ai.scanIdleMs)
				.onChange((v) => save({ scanIdleMs: v })),
		);

	new Setting(containerEl)
		.setName('Style note')
		.setDesc(
			'Optional instruction added to every prompt, for example "Keep my casual voice" or "Academic register".',
		)
		.addTextArea((ta) => {
			ta.setValue(ai.styleNote);
			ta.inputEl.rows = 2;
			ta.inputEl.addEventListener('change', () => save({ styleNote: ta.getValue() }));
		});

	new Setting(containerEl)
		.setName('Forget ignored AI suggestions')
		.setDesc(`${ai.ignored.length} ignored.`)
		.addButton((b) => b.setButtonText('Reset').onClick(() => save({ ignored: [] })));
}
