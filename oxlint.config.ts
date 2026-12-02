import cloudflare from "@cloudflare/oxlint-config";
import { defineConfig } from "oxlint";

// The preset's quality/* rules cover twelve anti-slop rules; the six it lacks come from the
// vendored plugin in tools/oxlint/anti-slop. tools/oxlint/anti-slop/UPSTREAM.md has the table.
export default defineConfig({
	extends: [cloudflare],
	env: cloudflare.env,
	ignorePatterns: [...cloudflare.ignorePatterns, "tools/oxlint/anti-slop/**"],
	jsPlugins: [{ name: "anti-slop", specifier: "./tools/oxlint/anti-slop/index.ts" }],
	overrides: [
		{
			files: ["tests/**/*.test.ts"],
			rules: {
				// node:test's top-level test() returns a promise the runner awaits itself; allowForKnownSafeCalls for node:test had no effect under oxlint 1.96 + tsrs (tried 2026-12-02).
				"typescript/no-floating-promises": "off",
			},
		},
	],
	rules: {
		"anti-slop/no-module-mocking": "error",
		// No schema library here: the typeof checks are the boundary parsers for the Fixer's JSON reply, ripgrep's JSON events and pi settings.
		"anti-slop/no-runtime-typeof": "off",
		"anti-slop/no-shape-in-symbol-names": "error",
		"anti-slop/no-unknown-parameters": "error",
		"anti-slop/require-readable-spacing": "error",
		"anti-slop/require-safety-comment-for-type-assertion": "error",
	},
});
