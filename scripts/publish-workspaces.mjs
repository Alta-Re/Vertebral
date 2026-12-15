#!/usr/bin/env node
/**
 * Publish every public workspace package in dependency order.
 *
 * npm refuses to publish a package whose internal dependencies are not on the registry yet,
 * so `@vertebral/cli` must go last and its eleven internals in topological order. Failures
 * stop the run loudly: a half-published stack cannot be withdrawn, only deprecated, so the
 * operator gets one clear failure instead of a pile of ETARGETs.
 *
 * Usage:
 *   node scripts/publish-workspaces.mjs --list                 # order only, no npm calls
 *   node scripts/publish-workspaces.mjs --dry-run              # npm publish --dry-run each
 *   node scripts/publish-workspaces.mjs                        # real publish (needs OIDC)
 *   node scripts/publish-workspaces.mjs --tag next             # publish under a dist-tag
 *   node scripts/publish-workspaces.mjs --only @vertebral/cli   # single package
 *
 * A dist-tag is mandatory when a package already exists at a higher version: @vertebral/cli was
 * published at 1.8.0, so npm refuses to move `latest` back to 0.1.0. Publishing the 0.1.0 stack
 * under `next` leaves `latest` where it is until the operator promotes it on purpose.
 */

import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
const listOnly = args.includes("--list");
const dryRun = args.includes("--dry-run");
const onlyIndex = args.indexOf("--only");
const only = onlyIndex === -1 ? null : args[onlyIndex + 1];
const tagIndex = args.indexOf("--tag");
const tag = tagIndex === -1 ? "latest" : args[tagIndex + 1];
if (!tag || tag.startsWith("--")) {
	console.error("--tag needs a value, e.g. --tag next");
	process.exit(2);
}

function loadWorkspacePackages() {
	const packages = new Map();
	for (const dir of readdirSync(join(repoRoot, "packages"))) {
		const dirPath = join(repoRoot, "packages", dir);
		let manifest;
		try {
			manifest = JSON.parse(readFileSync(join(dirPath, "package.json"), "utf8"));
		} catch {
			continue;
		}
		if (!manifest.name) continue;
		const declared = {
			...manifest.peerDependencies,
			...manifest.optionalDependencies,
			...manifest.dependencies,
		};
		packages.set(manifest.name, {
			name: manifest.name,
			version: manifest.version,
			private: manifest.private === true,
			dependencies: Object.keys(declared),
			dir: dirPath,
		});
	}
	return packages;
}

/** Kahn topological sort; ties broken alphabetically so the order is reproducible. */
function publishOrder(packages) {
	const internal = new Map([...packages].filter(([, p]) => !p.private));
	const indegree = new Map();
	const dependents = new Map([...internal.keys()].map((name) => [name, []]));

	for (const [name, pkg] of internal) {
		indegree.set(name, 0);
		for (const dep of pkg.dependencies) {
			if (!internal.has(dep)) continue;
			indegree.set(name, indegree.get(name) + 1);
			dependents.get(dep).push(name);
		}
	}

	const ready = [...internal.keys()].filter((name) => indegree.get(name) === 0).sort();
	const order = [];
	while (ready.length > 0) {
		const name = ready.shift();
		order.push(name);
		for (const dependent of dependents.get(name).sort()) {
			indegree.set(dependent, indegree.get(dependent) - 1);
			if (indegree.get(dependent) === 0) {
				ready.push(dependent);
				ready.sort();
			}
		}
	}

	if (order.length !== internal.size) {
		const stuck = [...internal.keys()].filter((name) => !order.includes(name));
		throw new Error(`dependency cycle among workspace packages: ${stuck.join(", ")}`);
	}
	return order;
}

const packages = loadWorkspacePackages();
const order = publishOrder(packages);
const target = only ? order.filter((name) => name === only) : order;

if (target.length === 0) {
	console.error(`--only ${only} matches no public workspace package`);
	process.exit(2);
}

console.log(`${dryRun ? "[dry run] " : ""}publish order (${target.length} packages):`);
for (const [index, name] of target.entries()) {
	console.log(`  ${String(index + 1).padStart(2)}. ${name}@${packages.get(name).version}`);
}

// Windows ships npm as a .cmd shim, which execFile cannot start without a shell.
function npmCommand() {
	return process.platform === "win32" ? "npm.cmd" : "npm";
}

if (listOnly) process.exit(0);

for (const [index, name] of target.entries()) {
	const pkg = packages.get(name);
	console.log(`\n=== ${index + 1}/${target.length} ${name}@${pkg.version} ===`);
	// Resume-safe: a mid-stack failure leaves the earlier packages published and npm forbids republishing an
	// existing version (E403 "cannot publish over the previously published version"), so a plain re-run would
	// wedge on package 1 forever. If the registry already lists this exact version, it is a completed step: skip it.
	if (!dryRun) {
		const escaped = name.replace("/", "%2f");
		const res = await fetch(`https://registry.npmjs.org/${escaped}`);
		if (res.ok) {
			const meta = await res.json();
			if (meta?.versions?.[pkg.version]) {
				console.log(`${name}@${pkg.version} is already on the registry - skipping (resume).`);
				continue;
			}
		}
	}
	const npmArgs = ["publish", "--access", "public", "--provenance", "--tag", tag];
	if (dryRun) npmArgs.push("--dry-run");
	try {
		execFileSync(npmCommand(), npmArgs, {
			cwd: pkg.dir,
			stdio: "inherit",
			env: process.env,
			// Node refuses to start a .cmd shim without a shell, and npm is one on Windows.
			shell: process.platform === "win32",
		});
	} catch (error) {
		console.error(`\npublish FAILED at ${name}@${pkg.version} (exit ${error.status ?? error.message}).`);
		console.error(
			"A partially published stack cannot be withdrawn, only deprecated. Correct the cause, then resume with --only for the remaining packages.",
		);
		process.exit(error.status ?? 1);
	}
}

console.log(`\nall ${target.length} packages published${dryRun ? " (dry run, registry unchanged)" : ""}.`);
