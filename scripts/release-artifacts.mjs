import { appendFileSync, lstatSync, readdirSync } from "node:fs";
import { resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

function artifactLayout(version) {
  return {
    "xsh-macos-aarch64": [`XSH_${version}_aarch64.dmg`],
    "xsh-macos-x86_64": [`XSH_${version}_x86_64.dmg`],
    "xsh-windows-x64": [
      `nsis/XSH_${version}_x64-setup.exe`,
      `msi/XSH_${version}_x64_en-US.msi`,
    ],
    "xsh-windows-arm64": [
      `nsis/XSH_${version}_arm64-setup.exe`,
      `msi/XSH_${version}_arm64_en-US.msi`,
    ],
    "xsh-linux-x86_64": [
      `deb/XSH_${version}_amd64.deb`,
      `rpm/XSH-${version}-1.x86_64.rpm`,
    ],
    "xsh-linux-aarch64": [
      `deb/XSH_${version}_arm64.deb`,
      `rpm/XSH-${version}-1.aarch64.rpm`,
    ],
  };
}

export async function resolveReleaseBuild(request, repository, sha) {
  if (!/^[0-9a-f]{40}$/.test(sha)) {
    throw new Error("Releases require a full commit SHA");
  }

  async function successfulRuns(workflow) {
    const { workflow_runs: runs } = await request(
      `/actions/workflows/${workflow}/runs`,
      { branch: "main", head_sha: sha, status: "success", per_page: "100" },
    );
    return runs.filter((run) =>
      run.head_sha === sha &&
      run.head_branch === "main" &&
      run.head_repository?.full_name === repository &&
      run.conclusion === "success" &&
      ["push", "workflow_dispatch"].includes(run.event),
    );
  }

  const [ci, builds] = await Promise.all([
    successfulRuns("ci.yml"),
    successfulRuns("build-artifacts.yml"),
  ]);
  if (!ci.length) {
    throw new Error(`No successful main CI for ${sha}. Retry publishing after CI succeeds.`);
  }

  const names = Object.keys(artifactLayout(""));
  for (const build of builds) {
    const { artifacts } = await request(`/actions/runs/${build.id}/artifacts`, { per_page: "100" });
    const installers = names.map((name) => artifacts.find((artifact) =>
      artifact.name === name &&
      artifact.expired === false &&
      artifact.size_in_bytes > 0 &&
      /^sha256:[a-f0-9]{64}$/.test(artifact.digest) &&
      Number.isSafeInteger(artifact.id),
    ));
    if (installers.every(Boolean)) {
      return { build, artifactIds: installers.map((artifact) => artifact.id) };
    }
  }

  throw new Error(
    `No successful main build with all six unexpired artifacts for ${sha}. ` +
    "Run or rerun Build desktop artifacts for that commit, then retry publishing.",
  );
}

export function verifyInstallers(directory, version) {
  const expected = new Set(
    Object.entries(artifactLayout(version)).flatMap(([artifact, files]) =>
      files.map((file) => `${artifact}/${file}`),
    ),
  );
  for (const file of expected) {
    const info = lstatSync(resolve(directory, file), { throwIfNoEntry: false });
    if (!info?.isFile() || info.size === 0) {
      throw new Error(`Missing or empty release installer: ${file}`);
    }
  }
  for (const file of readdirSync(directory, { recursive: true })) {
    const info = lstatSync(resolve(directory, file));
    if (!info.isDirectory() && !expected.has(file.split(sep).join("/"))) {
      throw new Error(`Unexpected release artifact: ${file}`);
    }
  }
}

async function main() {
  const [command, value, version] = process.argv.slice(2);
  if (command === "verify") {
    verifyInstallers(value, version);
    console.log(`Verified ten installers for ${version}`);
    return;
  }
  if (command !== "resolve") {
    throw new Error("Usage: release-artifacts.mjs resolve <commit> | verify <directory> <version>");
  }

  const { GITHUB_API_URL, GITHUB_REPOSITORY, GITHUB_TOKEN, GITHUB_OUTPUT } = process.env;
  async function request(path, query) {
    const url = new URL(`${GITHUB_API_URL}/repos/${GITHUB_REPOSITORY}${path}`);
    url.search = new URLSearchParams(query).toString();
    const headers = new Headers({ Accept: "application/vnd.github+json" });
    if (GITHUB_TOKEN) headers.set("Authorization", `Bearer ${GITHUB_TOKEN}`);
    const response = await fetch(url, {
      headers,
      signal: AbortSignal.timeout(30_000),
    });
    if (!response.ok) {
      throw new Error(`GitHub Actions API returned HTTP ${response.status} for ${path}`);
    }
    return response.json();
  }

  const { build, artifactIds } = await resolveReleaseBuild(request, GITHUB_REPOSITORY, value);
  appendFileSync(GITHUB_OUTPUT, `build_run_id=${build.id}\nartifact_ids=${artifactIds.join(",")}\n`);
  console.log(`Using verified build ${build.html_url} for ${value}`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main();
}
