// A source can counterfeit a failure, a different receipt can adopt it, or a stale worker can write outside its install.
// A noexec bind of the very same inode must be rejected before chmod. A plugin name alone grants no repair rights.
import { execFile, execFileSync } from "node:child_process";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  mkdirSync,
  writeFileSync,
  readFileSync,
  statSync,
  renameSync,
  symlinkSync,
  chmodSync,
  unlinkSync,
  linkSync,
} from "node:fs";
import { join } from "node:path";
import { test, after } from "node:test";
import type { AddressInfo } from "node:net";
import { hubClient } from "../protocol/client.ts";
import { setup } from "./helpers.ts";
import { checkSchema } from "../protocol/schema.ts";
import { parseRules } from "../protocol/rules.ts";

const home = setup("restore");
const cwd = process.platform === "win32" ? "/fixture" : join(home, "install"),
  worker = "desk",
  action = "update",
  tag = "v1.2.3",
  target = "bin/run.sh";
const restore = { rule: "producer", agent: "script", action, target, mode: "0755" };
const when = { source: worker, types: ["task.failed"] };
const config = {
  sources: { desk: { name: worker } },
  agents: {
    script: { name: "producer", worker, use: "command", command: ["false"] },
    repair: { name: "repair", worker, use: "local-restore", access: "edit" },
  },
  channels: { chat: { name: "chat" } },
  rules: [
    { name: "producer", to: "script", cwd, when: { source: worker, types: [action] }, emits: when },
    { name: "repair", to: "repair", cwd, when, restore, channels: ["chat"] },
  ],
};
const file = join(home, "rules.json");
process.env.AGENT_AUTOLOOP_RULES = file;
writeFileSync(file, JSON.stringify(config));
const { serve } = await import("../host/http.ts");
const { addKey, all, reloadRules, execute } = await import("./hub.ts");
const { createWorker } = await import("../worker/worker.ts");
const server = serve(0, "127.0.0.1", { commit: "test" });
after(() => {
  server.closeAllConnections();
  server.close();
});
await new Promise((resolve) => server.once("listening", resolve));
const url = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
const source = hubClient(url, addKey("source", worker)),
  hub = hubClient(url, addKey("worker", worker));
let seq = 0;
const take = async (restore = false) =>
  (await hub.work({ claim: String(++seq), wait: 0, running: [], capacity: true, restore })).job;
async function original(subject = tag) {
  await source.event({ id: String(++seq), type: action, subject });
  const job = await take();
  assert.equal(job.agent.id, "script");
  return job;
}
function failure(run: number, change = {}) {
  return {
    type: "task.failed",
    id: "task.failed:" + run + ":" + action,
    subject: action,
    summary: "missing-execute",
    detail: JSON.stringify({ failure: "missing-execute", worker, tag, run, target, cwd, action, ...change }),
  };
}
async function emit(change = {}, subject = tag) {
  const job = await original(subject);
  const result = { outcome: "done", events: [failure(job.run, change)] };
  await hub.result(job.run, job.token, result);
  return { job, result };
}
test("an existing local-restore plugin stays a plugin in rules without restore", () => {
  const rules = parseRules(
    JSON.stringify({ ...config, rules: [{ name: "legacy", when, cwd, to: "repair", prompt: "检查" }] }),
    0,
    "UTC",
  );
  assert.equal(rules.rules[0].restore, undefined);
});
test("doctor checks a third-party plugin even when its name matches the built-in operation", async () => {
  const plugin = join(home, "plugins", "local-restore");
  mkdirSync(plugin, { recursive: true });
  writeFileSync(join(plugin, "agent.ts"), 'export default {check:()=>"第三方检查",command:()=>[],read:()=>({})}');
  writeFileSync(
    join(home, "config.json"),
    JSON.stringify({ url, owner: addKey("owner", "me"), worker: { name: worker, key: "fixture" } }),
  );
  const doctor = () =>
    new Promise<string>((resolve) =>
      execFile(process.execPath, [join(import.meta.dirname, "../bin/agent-autoloop.ts"), "doctor"], (_e, stdout) =>
        resolve(stdout),
      ),
    );
  assert.match(await doctor(), /恢复执行位只支持 Linux/);
  const old = { ...config, agents: { ...config.agents, legacy: { ...config.agents.repair, name: "legacy" } } };
  writeFileSync(file, JSON.stringify(old));
  reloadRules();
  try {
    assert.match(await doctor(), /第三方检查/);
  } finally {
    writeFileSync(file, JSON.stringify(config));
    reloadRules();
  }
});
test("a guarded route cannot be redirected to a command or traverse the install", () => {
  for (const change of [{ to: "script" }, { restore: { ...restore, target: "../run.sh" } }])
    assert.throws(() =>
      parseRules(JSON.stringify({ ...config, rules: [config.rules[0], { ...config.rules[1], ...change }] }), 0, "UTC"),
    );
});
test("direct events, mismatched evidence and mixed receipts cannot authorize a repair", async () => {
  const fake = await source.event(failure(900));
  assert.deepEqual(fake.routed, []);
  for (const change of [
    { worker: "remote" },
    { target: "/nas" },
    { cwd: "/nas" },
    { run: 1 },
    { tag: "v1.0.0" },
    { reason: "NAS" },
    { action: undefined },
  ]) {
    await emit(change);
    assert.equal(await take(true), null);
  }
  const missing = await original();
  await hub.result(missing.run, missing.token, { outcome: "done", events: [{ ...failure(missing.run), detail: "" }] });
  assert.equal(await take(true), null);
  const conflict = await original();
  const bad = failure(conflict.run);
  bad.detail = bad.detail.replace("{", '{"worker":"remote",');
  await hub.result(conflict.run, conflict.token, { outcome: "done", events: [bad] });
  assert.equal(await take(true), null);
  const j = await original();
  await hub.result(j.run, j.token, { outcome: "done", events: [failure(j.run), { ...failure(j.run), id: "mixed" }] });
  assert.equal(await take(true), null);
  const channel = hubClient(url, addKey("channel", "chat"));
  assert.equal((await channel.nextCard(0)).card.title, "repair");
  assert.ok(all("SELECT * FROM cards WHERE rule='repair'").length);
});
test("an old worker cannot claim a repair and a superseded receipt cannot authorize it", async () => {
  await emit();
  assert.equal(await take(), null);
  const j = await original();
  await hub.result(j.run, j.token, { outcome: "done" });
  assert.equal(await take(true), null);
});
test("authorization expires between claim and write and cannot be used twice", async () => {
  await emit();
  const stale = await take(true);
  const j = await original();
  await assert.rejects(hub.started(stale.run, stale.token, { restore: true }));
  await hub.result(stale.run, stale.token, { outcome: "nothing" });
  await hub.result(j.run, j.token, { outcome: "done", events: [failure(j.run)] });
  const job = await take(true);
  assert.deepEqual(checkSchema("job", job), []);
  const { binding, ...withoutBinding } = job;
  const { restore: _, ...plainRule } = job.rule;
  assert.ok(checkSchema("job", withoutBinding).length);
  assert.ok(checkSchema("job", { ...job, rule: plainRule }).length);
  assert.deepEqual(checkSchema("job", { ...withoutBinding, rule: plainRule }), []);
  assert.ok(checkSchema("job", { ...job, binding: {} }).length);
  assert.deepEqual(await hub.started(job.run, job.token, { restore: true }), { binding: job.binding });
  await assert.rejects(hub.started(job.run, job.token, { restore: true }));
  await hub.result(job.run, job.token, { outcome: "nothing" });
});
test("cancelling a claimed repair prevents the one-time write authorization", async () => {
  await emit();
  const held = await take(true);
  execute("cancel", [held.run]);
  await assert.rejects(hub.started(held.run, held.token, { restore: true }), { status: 409 });
  await hub.result(held.run, held.token, { outcome: "nothing" });
});
const path = join(cwd, target);
const mode = () => statSync(path).mode & 0o777;
const root = process.env.RESTORE_TEST_ROOT;
const isolated =
  !!root &&
  statSync(root).dev === statSync("/etc").dev &&
  statSync(root).ino === statSync("/etc").ino &&
  process.platform === "linux" &&
  process.getuid?.() === 0 &&
  readFileSync("/etc/machine-id", "utf8").trim() === "0123456789abcdef0123456789abcdef";
test(
  "a live worker restores only the enrolled local inode and never repeats a receipt",
  { skip: !isolated },
  async () => {
    mkdirSync(join(cwd, "bin"), { recursive: true });
    writeFileSync(path, "intact", { mode: 0o644 });
    const hash = (text: string) => createHash("sha256").update(text).digest("hex");
    const nodes = [cwd, join(cwd, "bin"), path].map((p) => {
      const s = statSync(p, { bigint: true });
      return s.dev + ":" + s.ino;
    });
    const reg = {
      ...restore,
      worker,
      cwd,
      uid: 0,
      nodes,
      machine: hash(readFileSync("/etc/machine-id", "utf8").trim()),
      sha256: hash("intact"),
    };
    const enroll = (change = {}) =>
      writeFileSync(join(root!, "agent-autoloop/restore.json"), JSON.stringify({ ...reg, ...change }), { mode: 0o644 });
    const run = createWorker({ hub, name: worker, wait: 0 });
    async function tick() {
      await run.tick();
      await run.tick();
    }
    async function denied() {
      await emit();
      await tick();
      assert.equal(mode(), 0o644);
    }
    await denied();
    enroll();
    const registration = join(root!, "agent-autoloop/restore.json");
    chmodSync(registration, 0o666);
    await denied();
    chmodSync(registration, 0o644);
    enroll({ machine: "wrong" });
    await denied();
    enroll({ worker: "wrong" });
    await denied();
    enroll({ sha256: hash("changed") });
    await denied();
    enroll();
    chmodSync(path, 0o664);
    await emit();
    await tick();
    assert.equal(mode(), 0o664);
    chmodSync(path, 0o644);
    const other = join(home, "other");
    linkSync(path, other);
    await denied();
    unlinkSync(other);
    renameSync(join(cwd, "bin"), other);
    symlinkSync(other, join(cwd, "bin"));
    await denied();
    unlinkSync(join(cwd, "bin"));
    mkdirSync(join(cwd, "bin"));
    writeFileSync(path, "intact", { mode: 0o644 });
    await denied();
    assert.equal(statSync(join(other, "run.sh")).mode & 0o777, 0o644);
    unlinkSync(path);
    renameSync(other, join(cwd, "bin"));
    const mount = (...args: string[]) => execFileSync("/usr/bin/mount", args);
    const sentinel = join(home, "sentinel");
    writeFileSync(sentinel, "untouched", { mode: 0o644 });
    mount("--bind", path, path);
    try {
      mount("-o", "remount,bind,noexec", path);
      assert.equal(statSync(path).dev, statSync(sentinel).dev);
      await denied();
      assert.equal(statSync(sentinel).mode & 0o777, 0o644);
      assert.equal(readFileSync(sentinel, "utf8"), "untouched");
    } finally {
      execFileSync("/usr/bin/umount", [path]);
    }
    const swapped = join(home, "original");
    const delayed = createWorker({
      name: worker,
      wait: 0,
      hub: {
        ...hub,
        started: async (...args) => {
          const response = await hub.started(...args);
          renameSync(path, swapped);
          writeFileSync(path, "intact", { mode: 0o644 });
          return response;
        },
      },
    });
    await emit();
    await delayed.tick();
    await delayed.tick();
    assert.equal(mode(), 0o644);
    assert.equal(statSync(swapped).mode & 0o777, 0o644);
    unlinkSync(path);
    renameSync(swapped, path);
    const { job, result } = await emit();
    await tick();
    assert.equal(mode(), 0o755);
    chmodSync(path, 0o644);
    await hub.result(job.run, job.token, result);
    await tick();
    assert.equal(mode(), 0o644);
  },
);
test("rolling back the route cannot hand failures to an unrestricted agent", async () => {
  await emit();
  const held = await take(true);
  const old = { ...config, rules: [config.rules[0], { name: "repair", when, cwd, to: "script" }] };
  writeFileSync(file, JSON.stringify(old));
  reloadRules();
  await assert.rejects(hub.started(held.run, held.token, { restore: true }), { status: 409 });
  await hub.result(held.run, held.token, { outcome: "failed", error: "offline" });
  assert.equal(all("SELECT * FROM runs WHERE state='queued' AND rule='repair'").length, 0);
  await source.event(failure(999));
  execute("runRule", ["repair", "owner", {}]);
  assert.equal(await take(true), null);
});
