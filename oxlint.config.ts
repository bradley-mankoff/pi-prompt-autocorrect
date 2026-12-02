import cloudflare from "@cloudflare/oxlint-config";
import { defineConfig } from "oxlint";

// The preset's quality/* rules cover twelve anti-slop rules; the six it lacks come from the
// vendored plugin in tools/oxlint/anti-slop. tools/oxlint/anti-slop/UPSTREAM.md has the table.
export default defineConfig({
	extends: [cloudflare],
	env: cloudflare.env,
	ignorePatterns: [...cloudflare.ignorePatterns, "tools/oxlint/anti-slop/**"],
	jsPlugins: [{ name: "anti-slop", specifier: "./tools/oxlint/anti-slop/index.ts" }],
	rules: {
		"anti-slop/no-module-mocking": "error",
		"anti-slop/no-runtime-typeof": "error",
		"anti-slop/no-shape-in-symbol-names": "error",
		"anti-slop/no-unknown-parameters": "error",
		"anti-slop/require-readable-spacing": "error",
		"anti-slop/require-safety-comment-for-type-assertion": "error",
	},
});
