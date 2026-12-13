// Audit every class/id selector literal a p2 browser test names against the product source.
// The defect class found twice today (`.composer textarea`, `.read-only-bar`): a selector that matches nothing makes a wait
// burn its bound and makes a negative assertion vacuously true, so the test reports a product defect or a pass it never earned.
import fs from "node:fs";
import path from "node:path";

const walk = (dir, extRe, out = []) => {
	if (!fs.existsSync(dir)) return out;
	for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
		const p = path.join(dir, entry.name);
		if (entry.isDirectory()) {
			if (!/node_modules|dist|\.git$/.test(p)) walk(p, extRe, out);
		} else if (extRe.test(entry.name)) out.push(p);
	}
	return out;
};

const testFiles = fs.readdirSync("test/p2").filter((f) => f.endsWith(".ts"));
const productFiles = [...walk("src", /\.(tsx?|css|html)$/), ...walk("plugins", /\.(tsx?|css|html)$/)];
const productText = productFiles.map((p) => fs.readFileSync(p, "utf8")).join("\n");
const productNames = new Set();
// Every class-like token that appears anywhere in the product, including the literal fragments of template literals
// such as `kind-${view.kind}` -> "kind-".
for (const m of productText.matchAll(/[A-Za-z][A-Za-z0-9_-]*/g)) productNames.add(m[0]);
for (const m of productText.matchAll(/`([A-Za-z][A-Za-z0-9_-]*)\$\{/g)) productNames.add(m[1]);

const tokens = new Map();
for (const f of testFiles) {
	const t = fs.readFileSync(path.join("test/p2", f), "utf8");
	for (const m of t.matchAll(/["'`]([.#][A-Za-z][A-Za-z0-9_-]*)["'`]/g)) {
		if (!tokens.has(m[1])) tokens.set(m[1], new Set());
		tokens.get(m[1]).add(f);
	}
}

const missing = [];
for (const [token, where] of tokens) {
	const name = token.slice(1);
	// A hyphenated name is a whole token in the product; a bare word may appear as part of a longer class name, which is
	// why the check is membership in the product's token set rather than a substring search.
	if (!productNames.has(name)) missing.push([token, [...where].join(",")]);
}

console.log(`selector literals in test/p2: ${tokens.size}`);
console.log(`product files scanned:       ${productFiles.length}`);
console.log(`not found in the product:    ${missing.length}`);
console.log(
	"  (a .test-* class is usually added by the test itself with classList.add, which makes it a fixture marker",
);
console.log("   rather than a product selector; a dynamic class such as kind-counter is kind- plus a runtime value)");
for (const [token, where] of missing.sort()) console.log(`  ${token}  <- ${where}`);
