// Tauri NPM ↔ Rust version alignment check.
//
// The Tauri CLI refuses to build when an `@tauri-apps/*` npm package and its
// Rust crate are not on the same major.minor release, and a plain `cargo check`
// (which is allowed to update Cargo.lock) can silently drift them apart. That
// failure lands at the start of `tauri build` — i.e. minutes into a release
// matrix — so check it here instead, in milliseconds.
//
// Run with: node scripts/check-tauri-versions.mjs

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

/** npm packages whose Rust counterpart is not named after their suffix. */
const CRATE_BY_PACKAGE = {
	'@tauri-apps/api': 'tauri',
};

/** Rust crate that a Tauri npm package talks to, or null for tooling (CLI). */
function crateFor(pkg) {
	const mapped = CRATE_BY_PACKAGE[pkg];
	if (mapped) return mapped;

	const plugin = /^@tauri-apps\/plugin-(.+)$/.exec(pkg);
	return plugin ? `tauri-plugin-${plugin[1]}` : null;
}

/** Installed version (what the lockfile resolved), not the declared range. */
function npmVersion(pkg) {
	try {
		const manifest = readFileSync(
			join(root, 'node_modules', pkg, 'package.json'),
			'utf8',
		);
		return JSON.parse(manifest).version;
	} catch {
		return null;
	}
}

/** name → version for every crate pinned in src-tauri/Cargo.lock. */
function cargoVersions() {
	const lock = readFileSync(join(root, 'src-tauri', 'Cargo.lock'), 'utf8');
	const versions = new Map();

	for (const block of lock.split('[[package]]')) {
		const name = /^\s*name = "([^"]+)"/m.exec(block)?.[1];
		const version = /^\s*version = "([^"]+)"/m.exec(block)?.[1];
		if (name && version) versions.set(name, version);
	}

	return versions;
}

const majorMinor = (version) => version.split('.').slice(0, 2).join('.');

const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
const crates = cargoVersions();
const rows = [];
const mismatched = [];

for (const pkgName of Object.keys(pkg.dependencies ?? {})) {
	const crate = crateFor(pkgName);
	if (!crate) continue;

	const npm = npmVersion(pkgName);
	const rust = crates.get(crate);

	if (!npm || !rust) {
		rows.push({ pkgName, crate, npm, rust, ok: false });
		mismatched.push(`${pkgName} is not installed (run pnpm install)`);
		continue;
	}

	const ok = majorMinor(npm) === majorMinor(rust);
	rows.push({ pkgName, crate, npm, rust, ok });

	if (!ok) {
		mismatched.push(
			`${crate} ${rust} (Rust) vs ${pkgName} ${npm} (npm)`,
		);
	}
}

if (mismatched.length > 0) {
	console.error('Tauri NPM/Rust version mismatch — `tauri build` will fail:');
	for (const line of mismatched) console.error(`  ${line}`);
	console.error(
		'\nFix by upgrading the npm package to the same minor ' +
			'(`pnpm add <pkg>@^<crate major.minor>`) or pinning the crate back ' +
			'in src-tauri/Cargo.toml.',
	);
	process.exit(1);
}

const checked = rows.length;
console.log(
	`Tauri NPM/Rust versions aligned (${checked} package${checked === 1 ? '' : 's'} checked).`,
);
