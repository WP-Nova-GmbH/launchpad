// @effect-diagnostics nodeBuiltinImport:off - Inspect the exact POSIX permissions and files visible to the guest.
import { afterEach, describe, expect, it } from "vite-plus/test";
import * as Effect from "effect/Effect";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import {
  authorizeStagedSkillPaths,
  canReadStagedSkillFile,
  stageOrganizationSkillFiles,
} from "./OrganizationSkillDelivery.ts";

const roots: string[] = [];
const directory = async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "launchpad-skills-test-"));
  roots.push(root);
  return root;
};
afterEach(async () => {
  for (const root of roots.splice(0)) await fs.rm(root, { recursive: true, force: true });
});
const pass = { threadId: "thread-a", passId: "step-a/0", jobId: "job-a", names: ["review"] };
const pkg = (name: string, version: string) => ({
  name,
  version,
  description: "Review code",
  files: [
    { path: "SKILL.md", content: `Use scripts/check.sh (${version})` },
    { path: "scripts/check.sh", content: `#!/bin/sh\necho ${version}` },
  ],
});
const read = Effect.runPromise;

describe("selected organization skill files", () => {
  it("pins one complete version across capacity retries and uses fresh bytes on rework", async () => {
    const root = await directory();
    const first = await read(
      stageOrganizationSkillFiles(root, pass, Effect.succeed([pkg("review", "v1")])),
    );
    const current = Effect.succeed([pkg("review", "v2")]);
    expect(
      await read(stageOrganizationSkillFiles(root, pass, Effect.die("must not fetch on retry"))),
    ).toEqual(first);
    const rework = await read(
      stageOrganizationSkillFiles(root, { ...pass, passId: "step-a/1" }, current),
    );
    const helper = (file: string) => path.join(path.dirname(file), "scripts/check.sh");
    expect(await fs.readFile(helper(first[0]!.path), "utf8")).toContain("v1");
    expect(await fs.readFile(helper(rework[0]!.path), "utf8")).toContain("v2");
    expect((await fs.stat(helper(first[0]!.path))).mode & 0o007).toBe(0o005);
  });
  it("racing attempts agree on a single copy and a failed selection exposes no partial set", async () => {
    const root = await directory();
    const input = { ...pass, names: ["review", "other"] };
    const missing = await read(
      Effect.flip(stageOrganizationSkillFiles(root, input, Effect.succeed([pkg("review", "v1")]))),
    );
    expect(missing.reason).toBe("missing");
    expect(missing.message).toContain("other");
    expect(await fs.readdir(root)).toEqual([]);
    const attempts = await Promise.all(
      ["a", "b", "c"].map((version) =>
        read(
          stageOrganizationSkillFiles(
            root,
            input,
            Effect.succeed(input.names.map((name) => pkg(name, version))),
          ),
        ),
      ),
    );
    expect(attempts[0]).toEqual(attempts[1]);
    expect(attempts[0]).toEqual(attempts[2]);
    expect(
      new Set(await Promise.all(attempts[0]!.map(({ path: file }) => fs.readFile(file, "utf8"))))
        .size,
    ).toBe(1);
  });
  it("accepts only actual staged manifests under this thread, including after reopening a chat", async () => {
    const root = await directory();
    const chat = { threadId: pass.threadId, passId: "message-one", names: pass.names };
    const manifests = await read(
      stageOrganizationSkillFiles(root, chat, Effect.succeed([pkg("review", "chat")])),
    );
    await read(authorizeStagedSkillPaths(root, chat.threadId, manifests));
    expect(
      (await read(Effect.flip(authorizeStagedSkillPaths(root, "another-thread", manifests))))
        .reason,
    ).toBe("unavailable");
    const file = manifests[0]!.path;
    const other = path.join(root, "other");
    await fs.rename(file, other);
    await fs.symlink(other, file);
    expect(
      (await read(Effect.flip(authorizeStagedSkillPaths(root, chat.threadId, manifests)))).reason,
    ).toBe("unavailable");
  });
  it("allows only real files selected for this workflow pass, and keeps earlier private chat helpers readable", async () => {
    const root = await directory();
    const current = await read(
      stageOrganizationSkillFiles(root, pass, Effect.succeed([pkg("review", "v1")])),
    );
    const next = await read(
      stageOrganizationSkillFiles(
        root,
        { ...pass, passId: "step-b/0" },
        Effect.succeed([pkg("review", "v2")]),
      ),
    );
    const dir = path.dirname(current[0]!.path);
    const helper = path.join(dir, "scripts", "check.sh");
    expect(await read(canReadStagedSkillFile(root, pass.threadId, helper, current))).toBe(true);
    expect(await read(canReadStagedSkillFile(root, pass.threadId, helper, next))).toBe(false);
    expect(await read(canReadStagedSkillFile(root, pass.threadId, helper, []))).toBe(false);
    expect(await read(canReadStagedSkillFile(root, pass.threadId, helper))).toBe(true);
    expect(await read(canReadStagedSkillFile(root, "another-thread", helper))).toBe(false);
    const outside = path.join(root, "unrelated");
    await fs.writeFile(outside, "private");
    await fs.symlink(outside, path.join(dir, "linked"));
    await fs.symlink(path.dirname(helper), path.join(dir, "alias"));
    for (const invalid of [
      outside,
      dir,
      path.join(dir, "missing"),
      path.join(dir, "linked"),
      path.join(dir, "alias", "check.sh"),
      dir + "/scripts/../SKILL.md",
    ]) {
      expect(await read(canReadStagedSkillFile(root, pass.threadId, invalid, current))).toBe(false);
    }
  });
});
