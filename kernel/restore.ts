import { rows, type View, type Row } from "./evolve.ts";
import { eventsOf, workerOf, configuration } from "./query.ts";
import { ruleOf, eventRule } from "./rules.ts";
import { matchesFailure, type Binding } from "../protocol/restore.ts";

// Keep the reservation across rules rollbacks, including renamed rules and wildcard listeners.
export function reserved(view: View, source: string, type: string): boolean {
  return view.get("config", "rules")?.protectedRoutes?.includes(JSON.stringify([source, type])) ?? false;
}
export function hasReservedEvent(view: View, id: number) {
  return (
    !!view.get("config", "rules")?.protectedRoutes && eventsOf(view, id).some((e) => reserved(view, e.source, e.type))
  );
}
export function verified(view: View, run: Row): Binding | undefined {
  const rule = ruleOf(configuration(view), run.rule);
  const r = rule?.restore;
  if (
    !rule ||
    !r ||
    !eventRule(rule) ||
    run.agent !== rule.to ||
    run.cancel_at ||
    run.attempts ||
    run.rules_version !== view.get("config", "rules")!.version
  )
    return;
  const events = eventsOf(view, run.id);
  if (events.length !== 1) return;
  const [event] = events;
  if (!event.producer || event.sent || event.repair !== run.id) return;
  const p = view.get("runs", event.producer);
  if (
    !p ||
    p.state !== "done" ||
    p.cancel_at ||
    p.rule !== r.rule ||
    p.agent !== r.agent ||
    p.rules_version !== run.rules_version ||
    p.emitted !== JSON.stringify([event.id])
  )
    return;
  const [latest] = rows(view, "runs", { rule: r.rule }, 1, true);
  if (latest?.id !== p.id) return;
  const inputs = eventsOf(view, p.id);
  const worker = workerOf(view, p);
  const [input] = inputs;
  if (
    !worker ||
    worker !== workerOf(view, run) ||
    inputs.length !== 1 ||
    input.source !== worker ||
    input.type !== r.action ||
    !/^v\d+\.\d+\.\d+$/.test(input.subject)
  )
    return;
  const binding: Binding = {
    source: rule.when.source,
    type: rule.when.types[0],
    origin: {
      run: p.id,
      tag: input.subject,
      worker,
      action: r.action,
      cwd: rule.cwd,
      target: r.target,
      failure: "missing-execute",
    },
  };
  const { key: id, source, type, subject, summary, detail, link } = event;
  if (matchesFailure(binding, { id, source, type, subject, summary, detail, link })) return binding;
}
