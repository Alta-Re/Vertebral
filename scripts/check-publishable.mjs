#!/usr/bin/env node
/**
 * Pre-publish guard for the `@vertebral/cli` npm package.
 *
 * Publishing is irreversible: a version number that reaches the registry cannot be
 * withdrawn, only deprecated. Every check here exists because it can silently produce a
 * package that installs badly for other people while looking fine locally.
 *
 * Exit codes:
 *   0  ready to publish
 *   1  blocked, with one reason per line prefixed "BLOCKED:"
 *   2  usage/config error (could not evaluate the checks at all)
 *
 * Run: node scripts/check-publishable.mjs [--expect-version <x.y.z>]
 */

import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const pkgDir = join(repoRoot, "packages", "coding-agent");
const pkgPath = join(pkgDir, "package.json");

/** Scope owned by this workspace; its packages are published together with the CLI. */
const OWN_SCOPE = "@vertebral/";

/**
 * Scope this workspace does NOT own. A runtime dependency here resolves from someone
 * else's registry namespace — exactly the failure mode that made `@vertebral/cli@1.8.x`
 * uninstallable: it declared `@earendil-works/*` at versions upstream never published, so
 * `npm i` failed with ETARGET for every consumer.
 */
const FOREIGN_SCOPE = "@earendil-works/";

/** Dependency fields that ship to consumers and therefore must resolve on install. */
const RUNTIME_FIELDS = ["dependencies", "optionalDependencies", "peerDependencies"];

function readJson(path) {
	try {
		return JSON.parse(readFileSync(path, "utf8"));
	} catch (error) {
		console.error(`BLOCKED: cannot read ${path}: ${error.message}`);
		process.exit(2);
	}
}

/** Workspace package name -> { version, manifest }, read from disk so a rename cannot slip past. */
function workspacePackages() {
	const map = new Map();
	for (const dir of readdirSync(join(repoRoot, "packages"))) {
		try {
			const manifest = JSON.parse(readFileSync(join(repoRoot, "packages", dir, "package.json"), "utf8"));
			if (manifest.name) map.set(manifest.name, { version: manifest.version, manifest });
		} catch {
			// A directory without a manifest is not a workspace package.
		}
	}
	return map;
}

function git(args) {
	try {
		return execFileSync("git", args, { cwd: repoRoot, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
	} catch {
		return null;
	}
}

const blocked = [];
const notes = [];

const pkg = readJson(pkgPath);
const version = pkg.version;

if (!pkg.name) blocked.push("packages/coding-agent/package.json has no name");
if (pkg.private === true) blocked.push("packages/coding-agent/package.json is marked private");

// 1. Version/tag agreement. An unpublished version cannot be checked offline, so CI passes
//    the tag through --expect-version; without it, report what would be published.
const expectIndex = process.argv.indexOf("--expect-version");
if (expectIndex !== -1) {
	const expected = process.argv[expectIndex + 1];
	if (!expected) {
		console.error("usage: node scripts/check-publishable.mjs [--expect-version <x.y.z>]");
		process.exit(2);
	}
	if (expected.replace(/^v/, "") !== version) {
		blocked.push(`tag ${expected} does not match package.json version ${version}`);
	}
} else {
	notes.push(`no --expect-version given; publishing ${pkg.name}@${version} as found in package.json`);
}

// 2. Dependency provenance. Two distinct failures are fatal and look identical at install
//    time: a foreign scope, or an internal name that nothing in this repo publishes.
const workspace = workspacePackages();
const internalDeps = [];
for (const field of RUNTIME_FIELDS) {
	for (const [name, range] of Object.entries(pkg[field] ?? {})) {
		if (name.startsWith(FOREIGN_SCOPE)) {
			blocked.push(
				`${field} declares ${name}@${range} — the published CLI must not depend on the foreign scope ${FOREIGN_SCOPE}*`,
			);
		} else if (name.startsWith(OWN_SCOPE)) {
			if (!workspace.has(name)) {
				blocked.push(`${field} declares ${name}@${range} — no workspace package has that name, so nothing publishes it`);
				continue;
			}
			const workspaceVersion = workspace.get(name).version;
			if (range !== workspaceVersion) {
				blocked.push(
					`${field} pins ${name}@${range} but the workspace version is ${workspaceVersion}; install would demand a version this repo never publishes`,
				);
			}
			internalDeps.push(`${name}@${range}`);
		}
	}
}

if (internalDeps.length > 0) {
	notes.push(`${internalDeps.length} internal runtime dependencies must be published before the CLI: ${internalDeps.join(", ")}`);
}

// 3. Provenance and repository links resolve from this field. It shipped wrong in 1.8.0
//    (pointed at the upstream project) and was corrected in 1.8.2; guard the regression.
const repositoryUrl = pkg.repository?.url ?? pkg.repository ?? "";
if (!String(repositoryUrl).includes("Alta-Re/Vertebral")) {
	blocked.push(`repository does not point at this repo (got ${JSON.stringify(repositoryUrl)})`);
}

// 4. The publishable surface must exist and be a directory we actually intend to ship.
const files = pkg.files ?? [];
if (!files.includes("dist")) blocked.push('files[] does not include "dist"; the built CLI would not ship');
if (files.includes("src")) notes.push('files[] includes "src"; confirm this is intended for a published package');

// 5. A dirty tree means the tag does not describe what would be published.
const dirty = git(["status", "--porcelain"]);
if (dirty === null) {
	notes.push("git status unavailable; working-tree cleanliness not verified");
} else if (dirty !== "") {
	const count = dirty.split("\n").length;
	blocked.push(`working tree is dirty (${count} path${count === 1 ? "" : "s"}); a published version must match its tag`);
}

// 6. Every other publishable package gets the same provenance check. A foreign dependency
//    anywhere in the stack fails install for consumers of that package even if the CLI is
//    clean.
for (const [name, info] of workspace) {
	if (name === pkg.name) continue;
	const manifest = info.manifest;
	for (const field of RUNTIME_FIELDS) {
		for (const [dep, range] of Object.entries(manifest[field] ?? {})) {
			if (dep.startsWith(FOREIGN_SCOPE)) {
				blocked.push(`${name} ${field} declares foreign ${dep}@${range}`);
			} else if (dep.startsWith(OWN_SCOPE)) {
				const depVersion = workspace.get(dep).version;
				if (depVersion === undefined) {
					blocked.push(`${name} ${field} declares ${dep}@${range} which no workspace package publishes`);
				} else if (depVersion !== range) {
					blocked.push(`${name} ${field} pins ${dep}@${range} but the workspace version is ${depVersion}`);
				}
			}
		}
	}
}

// 7. Report.
for (const note of notes) console.log(`note: ${note}`);

if (blocked.length > 0) {
	for (const reason of blocked) console.error(`BLOCKED: ${reason}`);
	console.error(`\n${blocked.length} blocking reason${blocked.length === 1 ? "" : "s"}. Refusing to publish ${pkg.name}@${version}.`);
	process.exit(1);
}

console.log(`publishable: ${pkg.name}@${version} resolves entirely within scopes this repo publishes.`);
