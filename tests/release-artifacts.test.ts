import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { resolveReleaseBuild, verifyInstallers } from "../scripts/release-artifacts.mjs";

const repository = "example/xsh";
const sha = "a".repeat(40);
const run = {
  head_sha: sha,
  head_branch: "main",
  head_repository: { full_name: repository },
  conclusion: "success",
  event: "push",
};

const installers = [
  "xsh-macos-aarch64/XSH_1.2.3_aarch64.dmg",
  "xsh-macos-x86_64/XSH_1.2.3_x86_64.dmg",
  "xsh-windows-x64/nsis/XSH_1.2.3_x64-setup.exe",
  "xsh-windows-x64/msi/XSH_1.2.3_x64_en-US.msi",
  "xsh-windows-arm64/nsis/XSH_1.2.3_arm64-setup.exe",
  "xsh-windows-arm64/msi/XSH_1.2.3_arm64_en-US.msi",
  "xsh-linux-x86_64/deb/XSH_1.2.3_amd64.deb",
  "xsh-linux-x86_64/rpm/XSH-1.2.3-1.x86_64.rpm",
  "xsh-linux-aarch64/deb/XSH_1.2.3_arm64.deb",
  "xsh-linux-aarch64/rpm/XSH-1.2.3-1.aarch64.rpm",
];

const artifacts = [...new Set(installers.map((path) => path.split("/")[0]))]
  .map((name, index) => ({
    name, id: 40 + index, expired: false, size_in_bytes: 1, digest: `sha256:${"a".repeat(64)}`,
  }));

test("reuses all six artifacts from one successful build of the verified commit", async () => {
  const checked: string[] = [];
  const request = async (path: string, query: Record<string, string>) => {
    if (path.includes("/workflows/")) {
      assert.equal(query.head_sha, sha);
      assert.equal(query.branch, "main");
      assert.equal(query.status, "success");
    }
    if (path.endsWith("ci.yml/runs")) return { workflow_runs: [run] };
    if (path.endsWith("build-artifacts.yml/runs")) {
      return { workflow_runs: [
        { ...run, id: 1, head_sha: "b".repeat(40) },
        { ...run, id: 2, head_repository: { full_name: "fork/xsh" } },
        { ...run, id: 3, event: "pull_request" },
        { ...run, id: 4, conclusion: "failure" },
        { ...run, id: 5 },
        { ...run, id: 6, event: "workflow_dispatch" },
      ] };
    }
    checked.push(path);
    if (path === "/actions/runs/5/artifacts") {
      return { artifacts: [{ ...artifacts[0], expired: true }, ...artifacts.slice(1)] };
    }
    assert.equal(path, "/actions/runs/6/artifacts");
    return { artifacts };
  };

  const selected = await resolveReleaseBuild(request, repository, sha);
  assert.equal(selected.build.id, 6);
  assert.deepEqual(selected.artifactIds, artifacts.map(({ id }) => id));
  assert.deepEqual(checked, ["/actions/runs/5/artifacts", "/actions/runs/6/artifacts"]);
});

test("does not publish an unverified commit or combine incomplete builds", async () => {
  await assert.rejects(
    resolveReleaseBuild(async () => ({ workflow_runs: [{ ...run, conclusion: "failure" }] }), repository, sha),
    /No successful main CI/,
  );
  await assert.rejects(
    resolveReleaseBuild(async (path: string) => {
      if (path.endsWith("ci.yml/runs")) return { workflow_runs: [run] };
      if (path.endsWith("build-artifacts.yml/runs")) return { workflow_runs: [{ ...run, id: 7 }, { ...run, id: 8 }] };
      return { artifacts: path.includes("/7/") ? artifacts.slice(0, 3) : artifacts.slice(3) };
    }, repository, sha),
    /No successful main build with all six unexpired artifacts/,
  );
});

test("requires the exact versioned installers for each downloaded artifact", (t) => {
  const directory = mkdtempSync(join(tmpdir(), "xsh-release-artifacts-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  for (const file of installers) {
    const destination = join(directory, file);
    mkdirSync(dirname(destination), { recursive: true });
    writeFileSync(destination, "installer");
  }

  verifyInstallers(directory, "1.2.3");
  assert.throws(() => verifyInstallers(directory, "1.2.4"), /Missing or empty release installer/);

  const last = join(directory, installers.at(-1)!);
  writeFileSync(last, "");
  assert.throws(() => verifyInstallers(directory, "1.2.3"), /Missing or empty release installer/);
  writeFileSync(last, "installer");

  writeFileSync(join(directory, "xsh-windows-x64/nsis/XSH_1.2.2_x64-setup.exe"), "old installer");
  assert.throws(() => verifyInstallers(directory, "1.2.3"), /Unexpected release artifact/);
});
