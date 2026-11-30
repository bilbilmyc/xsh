import assert from "node:assert/strict";
import { test } from "node:test";
import { planSshConfigImport, sshConfigDraft } from "../apps/desktop/src/ssh-config-import.ts";
import type { SavedSession, SshConfigEntry } from "../apps/desktop/src/types.ts";

const host: SshConfigEntry = {
  alias: "ops", hostname: "example.test", port: 22, username: "ops", sourcePath: "/home/ops/.ssh/config",
  identityFile: null, identityFiles: [], proxyJump: "jump", configuredJumpIdentityFile: null, proxyRoute: [], routeError: null,
};

function saved(): SavedSession {
  return { ...sshConfigDraft({ entry: host }), id: "saved", createdAt: "", updatedAt: "",
    authentication: { type: "password", credentialRef: "existing-credential" },
    proxyJumpAuthentication: { type: "privateKey", privateKeyPath: "/keys/jump", passphraseRef: "jump-credential" },
    notes: "ops notes", groupId: "ops-group", favorite: true };
}

test("refresh of an imported host retains its credentials and local session settings", () => {
  const existing = saved();
  const [row] = planSshConfigImport([{ ...host, configuredJumpIdentityFile: "/keys/jump" }], [existing]);
  assert.equal(row.problem, undefined);
  const draft = sshConfigDraft(row);
  assert.deepEqual(draft.authentication, existing.authentication);
  assert.deepEqual(draft.proxyJumpAuthentication, existing.proxyJumpAuthentication);
  assert.equal(draft.notes, existing.notes);
  assert.equal(draft.groupId, existing.groupId);
  assert.equal(draft.favorite, true);
});

test("an ambiguous alias or a configuration change that would discard or reassign a saved credential needs manual resolution", () => {
  const existing = saved();
  const conflict = (entry: SshConfigEntry) => assert.ok(planSshConfigImport([entry], [existing])[0].problem);
  conflict({ ...host, username: "different" });
  conflict({ ...host, hostname: "new.example.test" });
  conflict({ ...host, identityFile: "/keys/other" });
  conflict({ ...host, proxyJump: "elsewhere" });
  conflict({ ...host, configuredJumpIdentityFile: "/keys/other-jump" });
  assert.ok(planSshConfigImport([host], [existing, { ...existing, id: "other", name: "OPS" }])[0].problem);
});
