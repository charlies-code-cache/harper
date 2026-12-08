import type { LintConfig } from 'harper.js';

/**
 * Rules that Harper's curated config turns on, but that are off in the extension until the user
 * turns them on. The stored config keeps `null` ("Default") for them; only the linter sees `false`.
 */
export const RULES_OFF_BY_DEFAULT = ['NumericRangeEnDash', 'ToDoHyphen', 'UseTitleCase'] as const;

/** The config to lint with: rules the user made no choice about get the extension's default. */
export function withExtensionDefaults(config: LintConfig): LintConfig {
	return {
		...config,
		...Object.fromEntries(RULES_OFF_BY_DEFAULT.map((rule) => [rule, config[rule] ?? false])),
	};
}

/** `config` with no choice made for the rules that are off by default. */
export function withoutExtensionDefaults(config: LintConfig): LintConfig {
	return { ...config, ...Object.fromEntries(RULES_OFF_BY_DEFAULT.map((rule) => [rule, null])) };
}

/**
 * Harper Desktop sends `null` for a rule that is on by its own default, which would turn these
 * rules off here. Keep them on if the user turned them on in the extension.
 */
export function keepEnabledRules(remote: LintConfig, local: LintConfig): LintConfig {
	const kept = RULES_OFF_BY_DEFAULT.filter((rule) => remote[rule] == null && local[rule] === true);
	return { ...remote, ...Object.fromEntries(kept.map((rule) => [rule, true])) };
}
