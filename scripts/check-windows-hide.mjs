#!/usr/bin/env node
// Keep console programs started by a console-less Windows host from opening a console window.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { NodeFlags, SyntaxKind } from "typescript/unstable/ast";
import {
	isAsExpression,
	isBindingElement,
	isCallExpression,
	isComputedPropertyName,
	isElementAccessExpression,
	isIdentifier,
	isImportClause,
	isImportSpecifier,
	isNamespaceImport,
	isNoSubstitutionTemplateLiteral,
	isObjectLiteralExpression,
	isParenthesizedExpression,
	isPropertyAccessExpression,
	isPropertyAssignment,
	isSatisfiesExpression,
	isShorthandPropertyAssignment,
	isSpreadAssignment,
	isStringLiteral,
	isVariableDeclaration,
} from "typescript/unstable/ast/is";
import { API } from "typescript/unstable/sync";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const ignoredDirectories = new Set(["__tests__", "coverage", "dist", "docs", "fixtures", "node_modules", "test", "tests"]);
const launches = new Set(["spawn", "spawnSync", "exec", "execSync", "execFile", "execFileSync", "fork"]);
const moduleNames = new Map([
	["node:child_process", "child_process"],
	["child_process", "child_process"],
	["cross-spawn", "cross-spawn"],
	["node:util", "util"],
	["util", "util"],
]);

// Each entry covers one call, not a file or every use of a given executable.
const allowlist = [
	{
		path: "apps/p2/src/hosts/tui-actions.ts",
		call: /^spawn\(command!,\s*\[\.\.\.args,\s*file\],/,
		reason: "The external editor inherits the terminal; a console editor (e.g. Vim) must be able to interact with it.",
	},
	{
		path: "packages/coding-agent/src/modes/interactive/external-editor.ts",
		call: /^spawn\(editor,\s*\[\.\.\.editorArgs,\s*filePath\],/,
		reason: "The user chooses the editor; console editors require the inherited console and stdin (GUI editors do not).",
	},
	{
		path: "apps/p2/src/runtime/server-name-file.ts",
		call: /^promisify\(execFile\)\("scutil",\s*\["--get",\s*"ComputerName"\],/,
		reason: "This name lookup only runs in the darwin branch.",
	},
	{
		path: "packages/coding-agent/src/utils/shell.ts",
		call: /^spawnSync\("which",\s*\[executable\],/,
		reason: "Only reached on non-Windows; the Windows branch returns after the hidden `where` probe.",
	},
	...[
		/^execFileSync\("qemu-img",\s*\["info",/,
		/^execFileSync\("qemu-img",\s*\["resize",/,
		/^execFileSync\("qemu-img",\s*\["create",/,
		/^spawn\(process\.execPath,\s*\[self,\s*"serve",/,
	].map((call) => ({
		path: "apps/p2/plugins/envs/sandbox/p2-sandbox.mjs",
		call,
		reason: "The deployed launcher starts this script only on Linux hosts with KVM and QEMU.",
	})),
];

function collectFiles(directory, files) {
	if (!existsSync(join(root, directory))) return;
	for (const entry of readdirSync(join(root, directory), { withFileTypes: true })) {
		const path = `${directory}/${entry.name}`;
		if (entry.isDirectory()) {
			if (!ignoredDirectories.has(entry.name) && path !== "packages/coding-agent/src/core/export-html/vendor") {
				collectFiles(path, files);
			}
		} else if (
			entry.isFile() && /\.(?:[cm]?[jt]s|[jt]sx)$/.test(entry.name) && !/\.(?:d|test|spec)\.[cm]?[jt]sx?$/.test(entry.name)
		) {
			files.push(path);
		}
	}
}

function unwrap(node) {
	while (node && (isParenthesizedExpression(node) || isAsExpression(node) || isSatisfiesExpression(node))) {
		node = node.expression;
	}
	return node;
}

function nameOf(node) {
	if (!node) return undefined;
	if (isIdentifier(node) || isStringLiteral(node) || isNoSubstitutionTemplateLiteral(node)) return node.text;
	if (isComputedPropertyName(node)) return stringOf(node.expression);
	return undefined;
}

function stringOf(node) {
	return node && (isStringLiteral(node) || isNoSubstitutionTemplateLiteral(node)) ? node.text : undefined;
}

function isConst(node) {
	return node && isVariableDeclaration(node) && (node.parent.flags & NodeFlags.Const) !== 0;
}

// Resolve local bindings with the checker so a shadowed name isn't mistaken for a Node API.
function bindingOf(node, checker) {
	return checker.getSymbolAtLocation(node)?.declarations[0]?.resolve();
}

function member(module, name) {
	if (module === "child_process" && launches.has(name)) return name;
	if (module === "cross-spawn" && name === "spawn") return "cross-spawn";
	if (module === "cross-spawn" && name === "sync") return "spawnSync";
	if (module === "util" && name === "promisify") return "promisify";
	return undefined;
}

function apiOf(expression, checker, seen = new Set()) {
	const node = unwrap(expression);
	if (!node || seen.has(node)) return undefined;
	seen.add(node);
	if (isIdentifier(node)) {
		const binding = bindingOf(node, checker);
		if (!binding) return undefined;
		if (isImportSpecifier(binding) || isNamespaceImport(binding) || isImportClause(binding)) {
			let clause = binding;
			while (!isImportClause(clause)) clause = clause.parent;
			const module = moduleNames.get(stringOf(clause.parent.moduleSpecifier));
			if (isImportSpecifier(binding)) {
				return binding.isTypeOnly ? undefined : member(module, nameOf(binding.propertyName ?? binding.name));
			}
			return module;
		}
		if (isConst(binding)) return apiOf(binding.initializer, checker, seen);
		if (isBindingElement(binding) && isConst(binding.parent.parent)) {
			return member(apiOf(binding.parent.parent.initializer, checker, seen), nameOf(binding.propertyName ?? binding.name));
		}
	} else if (isPropertyAccessExpression(node) || isElementAccessExpression(node)) {
		const property = isPropertyAccessExpression(node) ? node.name.text : stringOf(node.argumentExpression);
		return member(apiOf(node.expression, checker, seen), property);
	} else if (isCallExpression(node)) {
		if (isIdentifier(node.expression) && node.expression.text === "require" && !bindingOf(node.expression, checker)) {
			return moduleNames.get(stringOf(node.arguments[0]));
		}
		if (apiOf(node.expression, checker, seen) === "promisify") return apiOf(node.arguments[0], checker, seen);
	}
	return undefined;
}

// An unknown spread/computed key could overwrite windowsHide; require `true` after it.
// Return undefined for a known object that simply does not mention windowsHide.
function hiddenOption(expression, checker, seen = new Set()) {
	const node = unwrap(expression);
	if (!node || seen.has(node)) return false;
	seen.add(node);
	if (isIdentifier(node)) {
		const binding = bindingOf(node, checker);
		return isConst(binding) && hiddenOption(binding.initializer, checker, seen);
	}
	if (!isObjectLiteralExpression(node)) return false;
	for (let i = node.properties.length - 1; i >= 0; i--) {
		const property = node.properties[i];
		if (isSpreadAssignment(property)) {
			const hidden = hiddenOption(property.expression, checker, seen);
			if (hidden !== undefined) return hidden;
			continue;
		}
		const name = nameOf(property.name);
		if (name === undefined) return false;
		if (name !== "windowsHide") continue;
		if (isPropertyAssignment(property)) return unwrap(property.initializer).kind === SyntaxKind.TrueKeyword;
		if (isShorthandPropertyAssignment(property)) {
			const binding = checker.getShorthandAssignmentValueSymbol(property)?.valueDeclaration?.resolve();
			return isConst(binding) && unwrap(binding.initializer)?.kind === SyntaxKind.TrueKeyword;
		}
		return false;
	}
	return undefined;
}

const files = [];
for (const area of ["packages", "apps"]) {
	if (!existsSync(join(root, area))) continue;
	for (const entry of readdirSync(join(root, area), { withFileTypes: true })) {
		if (!entry.isDirectory()) continue;
		collectFiles(`${area}/${entry.name}/src`, files);
		collectFiles(`${area}/${entry.name}/${area === "apps" ? "plugins" : "extensions"}`, files);
	}
}

// As in check-ts-relative-imports, use a synthetic project: binding names does not need library/type resolution.
const configPath = join(root, "tsconfig.check-windows-hide.json");
const config = JSON.stringify({
	compilerOptions: { allowJs: true, noResolve: true, noLib: true, types: [] },
	files: files.map((file) => join(root, file)),
});
const api = new API({
	cwd: root,
	fs: {
		fileExists: (name) => (resolve(name) === configPath ? true : undefined),
		readFile: (name) => (resolve(name) === configPath ? config : undefined),
	},
});

const failures = [];
const used = new Set();
let checked = 0;
try {
	const { checker, program } = api.updateSnapshot({ openProjects: [configPath] }).getProject(configPath);
	for (const file of files.sort()) {
		const source = program.getSourceFile(join(root, file));
		if (!source) throw new Error(`Could not parse ${file}`);
		// No cross-file call resolution is needed: wrappers themselves must hide their actual spawns.
		if (!/(?:child_process|cross-spawn)/.test(readFileSync(join(root, file), "utf8"))) continue;
		function visit(node) {
			if (isCallExpression(node)) {
				const method = apiOf(node.expression, checker);
				if (launches.has(method) || method === "cross-spawn") {
					checked++;
					const args = node.arguments;
					const hidden =
						hiddenOption(args[1], checker) ||
						(method !== "exec" && method !== "execSync" && hiddenOption(args[2], checker));
					if (!hidden) {
						const exception = allowlist.find((entry) => entry.path === file && entry.call.test(node.getText(source)));
						if (exception && !used.has(exception)) used.add(exception);
						else {
							const { line, character } = source.getLineAndCharacterOfPosition(node.getStart(source));
							failures.push(`${file}:${line + 1}:${character + 1}: ${method} must pass windowsHide: true`);
						}
					}
				}
			}
			node.forEachChild(visit);
		}
		visit(source);
	}
} finally {
	api.close();
}

for (const entry of allowlist) {
	if (existsSync(join(root, entry.path)) && !used.has(entry)) {
		failures.push(`${relative(root, join(root, entry.path)).split(sep).join("/")}: stale allowlist entry ${entry.call}`);
	}
}
if (failures.length > 0) {
	console.error(failures.join("\n"));
	process.exit(1);
}
console.log(`Windows console hiding: checked ${checked} launches in ${files.length} source files (${used.size} allowlisted).`);
