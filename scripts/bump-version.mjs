// Keep every version string in the repository in sync.
//
// XSH carries its version in five places: the root package.json, the desktop
// package (which the frontend reads directly for the About panel), the Tauri
// config that names the installer, the Cargo workspace, and Cargo.lock. Editing
// them by hand has already drifted once (the root package stayed at 0.4.0 while
// everything else moved to 0.5.0), so this script owns the whole set.
//
//   node scripts/bump-version.mjs <version>   # write a new version everywhere
//   node scripts/bump-version.mjs --check     # verify they already agree

import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const root = new URL("..", import.meta.url);
const SEMVER = /^[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?$/;

/** Each target knows how to read and rewrite its own version field. */
const targets = [
  {
    name: "package.json",
    path: "package.json",
    read: (text) => JSON.parse(text).version,
    write: (text, version) => {
      const data = JSON.parse(text);
      data.version = version;
      return `${JSON.stringify(data, null, 2)}\n`;
    },
  },
  {
    name: "apps/desktop/package.json",
    path: "apps/desktop/package.json",
    read: (text) => JSON.parse(text).version,
    write: (text, version) => {
      const data = JSON.parse(text);
      data.version = version;
      return `${JSON.stringify(data, null, 2)}\n`;
    },
  },
  {
    name: "tauri.conf.json",
    path: "apps/desktop/src-tauri/tauri.conf.json",
    read: (text) => JSON.parse(text).version,
    write: (text, version) => {
      const data = JSON.parse(text);
      data.version = version;
      return `${JSON.stringify(data, null, 2)}\n`;
    },
  },
  {
    name: "Cargo.toml (workspace)",
    path: "Cargo.toml",
    // The first `version = "..."` under [workspace.package].
    read: (text) => sectionVersion(text).version,
    write: (text, version) =>
      replaceSectionVersion(text, version),
  },
  {
    name: "Cargo.lock",
    path: "Cargo.lock",
    // Only the workspace members; dependency versions are untouched.
    read: (text) => lockWorkspaceVersion(text),
    write: (text, version) => replaceLockVersion(text, version),
  },
];

const workspaceMembers = [
  "desktop",
  "xsh-domain",
  "xsh-storage",
  "xsh-ssh",
  "xsh-sftp",
  "xsh-ftp",
  "xsh-security",
  "xsh-rdp",
  "xsh-wsl",
];

function sectionVersion(text) {
  const marker = text.indexOf("[workspace.package]");
  if (marker === -1) throw new Error("Cargo.toml has no [workspace.package]");
  const end = text.indexOf("[", marker + 1);
  const body = text.slice(marker, end === -1 ? undefined : end);
  const match = body.match(/^version\s*=\s*"(.+)"/m);
  if (!match) throw new Error("Cargo.toml [workspace.package] has no version");
  return { version: match[1], index: marker + body.indexOf(match[0]) };
}

function replaceSectionVersion(text, version) {
  const { index } = sectionVersion(text);
  const original = text.slice(index).match(/^version\s*=\s*"(.+)"/)[0];
  return text.slice(0, index) + original.replace(/".*"/, `"${version}"`) + text.slice(index + original.length);
}

function lockBlocks(text) {
  const blocks = [];
  const regex = /^\[\[package\]\]\n((?:.+\n)*)/gm;
  for (const match of text.matchAll(regex)) {
    const body = match[1];
    const name = body.match(/name = "(.+)"/)?.[1];
    if (workspaceMembers.includes(name)) {
      blocks.push({ name, start: match.index, end: match.index + match[0].length, body });
    }
  }
  return { blocks };
}

function lockWorkspaceVersion(text) {
  const { blocks } = lockBlocks(text);
  const versions = new Set(
    blocks.map((block) => block.body.match(/version = "(.+)"/)?.[1]),
  );
  if (versions.size === 0) throw new Error("Cargo.lock has no workspace member versions");
  return [...versions][0];
}

function replaceLockVersion(text, version) {
  let result = text;
  const { blocks } = lockBlocks(text);
  // Replace from the end so earlier offsets stay valid.
  for (const block of blocks.reverse()) {
    const updated = block.body.replace(/version = "(.+)"/, `version = "${version}"`);
    result =
      result.slice(0, block.start) + `[[package]]\n${updated}` + result.slice(block.end);
  }
  return result;
}

function main() {
  const argument = process.argv[2];
  const checkOnly = argument === "--check";
  const requested = checkOnly ? null : argument;

  if (!checkOnly && (!requested || !SEMVER.test(requested))) {
    fail("用法：node scripts/bump-version.mjs <version> | --check\n版本必须形如 1.2.3");
  }

  const current = targets.map((target) => {
    const text = readFileSync(new URL(target.path, root), "utf8");
    return { target, text, version: target.read(text) };
  });

  const distinct = new Set(current.map((entry) => entry.version));
  if (checkOnly) {
    if (distinct.size === 1) {
      console.log(`版本一致：${[...distinct][0]}`);
      return;
    }
    for (const { target, version } of current) {
      console.error(`  ${target.path}: ${version}`);
    }
    fail("版本号不一致，请运行 node scripts/bump-version.mjs <version> 统一");
  }

  if (distinct.size === 1 && [...distinct][0] === requested) {
    console.log(`版本已经是 ${requested}，无需修改`);
    return;
  }

  for (const { target, text } of current) {
    const next = target.write(text, requested);
    writeFileSync(new URL(target.path, root), next);
    console.log(`已更新 ${target.path} → ${requested}`);
  }
}

function fail(message) {
  console.error(message);
  process.exit(1);
}

main();
