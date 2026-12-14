// No pathname is used twice for authorization and mutation. Linux procfs lets us walk relative to pinned descriptors.
import { createHash } from "node:crypto";
import { constants, openSync, closeSync, fstatSync, statfsSync, readFileSync, fchmodSync, accessSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { checkSchema } from "../protocol/schema.ts";
import type { Job } from "../protocol/job.ts";
import { matchesFailure, safePath } from "../protocol/restore.ts";
import type { Result } from "../protocol/validate.ts";

const hash = (value: Buffer | string) => createHash("sha256").update(value).digest("hex");
function requireLocal(ok: unknown): asserts ok {
  if (!ok) throw new Error("无法确认本机身份、安装记录或目标文件");
}
const proc = (fd: number) => "/proc/self/fd/" + fd;
// Bind mounts share device and inode, but have independent execution flags.
function checkMount(fd: number) {
  const info = readFileSync("/proc/self/fdinfo/" + fd, "utf8");
  const id = /^mnt_id:\s*(\d+)$/m.exec(info)?.[1];
  requireLocal(id);
  const mounts = readFileSync("/proc/self/mountinfo", "utf8")
    .split("\n")
    .filter((line) => line.startsWith(id + " "));
  requireLocal(mounts.length === 1);
  const flags = mounts[0].split(" ")[5]?.split(",");
  requireLocal(flags?.includes("rw") && !flags.includes("noexec"));
}
function walk(path: string, system: boolean, visit: (fd: number, index: number, last: boolean) => void) {
  const parts = path.split("/").slice(1);
  let base = "";
  const held: number[] = [];
  try {
    for (const [i, part] of parts.entries()) {
      const last = i === parts.length - 1;
      const fd = openSync(
        base + "/" + part,
        constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK | (last ? 0 : constants.O_DIRECTORY),
      );
      held.push(fd);
      base = proc(fd);
      const s = fstatSync(fd);
      // ext, XFS, Btrfs and tmpfs. Unknown and network filesystems must never receive chmod.
      requireLocal([0xef53, 0x58465342, 0x9123683e, 0x01021994].includes(statfsSync(base).type));
      requireLocal(last ? s.isFile() && s.nlink === 1 : s.isDirectory());
      if (system) requireLocal(s.uid === 0 && !(s.mode & 0o022));
      visit(fd, i, last);
    }
  } finally {
    for (const fd of held.reverse()) closeSync(fd);
  }
}
function systemFile(path: string) {
  let text = "";
  walk(path, true, (fd, _, last) => {
    if (last) {
      if (path.endsWith("/restore.json")) requireLocal((fstatSync(fd).mode & 0o7777) === 0o644);
      text = readFileSync(fd, "utf8");
    }
  });
  return text;
}

export async function restoreLocal(job: Job, name: string, confirm: () => Promise<unknown>): Promise<Result> {
  try {
    const { binding, rule, context, agent } = job;
    const r = rule.restore;
    requireLocal(
      process.platform === "linux" &&
        checkSchema("job", job).length === 0 &&
        binding &&
        r &&
        agent.use === "local-restore" &&
        agent.access === "edit" &&
        !agent.command &&
        !agent.program &&
        job.attempt === 1,
    );
    const { origin } = binding;
    requireLocal(
      context.events.length === 1 &&
        matchesFailure(binding, context.events[0]) &&
        binding.source === name &&
        origin.worker === name &&
        origin.cwd === rule.cwd &&
        origin.action === r.action &&
        origin.target === r.target &&
        origin.failure === "missing-execute" &&
        /^v\d+\.\d+\.\d+$/.test(origin.tag) &&
        r.mode === "0755" &&
        safePath(r.target) &&
        rule.cwd.startsWith("/") &&
        safePath(rule.cwd.slice(1)),
    );
    const inspect = (apply: boolean) => {
      const record = JSON.parse(systemFile("/etc/agent-autoloop/restore.json"));
      const machine = systemFile("/etc/machine-id").trim();
      requireLocal(
        /^[0-9a-f]{32}$/.test(machine) &&
          !/^0+$/.test(machine) &&
          record.machine === hash(machine) &&
          record.uid === process.getuid!(),
      );
      for (const [key, value] of Object.entries({ ...r, worker: name, cwd: rule.cwd }))
        requireLocal(record[key] === value);
      const offset = rule.cwd.split("/").length - 2;
      requireLocal(Array.isArray(record.nodes) && record.nodes.length === r.target.split("/").length + 1);
      walk(rule.cwd + "/" + r.target, false, (fd, index, last) => {
        const s = fstatSync(fd, { bigint: true });
        if (index < offset) return;
        requireLocal(
          s.uid === BigInt(record.uid) && !(s.mode & 0o022n) && record.nodes[index - offset] === s.dev + ":" + s.ino,
        );
        if (!last) return;
        requireLocal((s.mode & 0o7777n) === 0o644n && hash(readFileSync(fd)) === record.sha256);
        checkMount(fd);
        if (!apply) return;
        const check = fstatSync(fd, { bigint: true });
        requireLocal(check.ctimeNs === s.ctimeNs && check.nlink === 1n && check.mode === s.mode);
        fchmodSync(fd, 0o755);
        requireLocal((fstatSync(fd).mode & 0o7777) === 0o755);
        accessSync(proc(fd), constants.X_OK);
      });
    };
    inspect(false);
    requireLocal(isDeepStrictEqual(await confirm(), { binding }));
    // The request can take seconds. Never use a path or digest checked only before that wait.
    inspect(true);
    return { outcome: "done", summary: "已恢复本机文件的执行权限" };
  } catch {
    const text = "无法核实本机安装记录、原轮或文件权限，维修未确认完成，请检查。";
    return { outcome: "nothing", summary: text, notice: [{ title: "本机维修未完成", text }] };
  }
}
