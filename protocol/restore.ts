export type Origin = {
  run: number;
  tag: string;
  worker: string;
  action: string;
  cwd: string;
  target: string;
  failure: "missing-execute";
};
export type Binding = { origin: Origin; source: string; type: string };
export function matchesFailure(
  binding: Binding,
  event: { id: string; source: string; type: string; subject: string; summary: string; detail: string; link: string },
) {
  const { origin, source, type } = binding;
  if (
    event.id !== type + ":" + origin.run + ":" + origin.action ||
    event.source !== source ||
    event.type !== type ||
    event.subject !== origin.action ||
    event.summary !== origin.failure ||
    event.link !== ""
  )
    return false;
  try {
    const value = JSON.parse(event.detail);
    if (!value || Object.keys(value).length !== Object.keys(origin).length) return false;
    // Re-encode the flat object in input order so duplicate keys cannot hide a conflict.
    return (
      Object.entries(origin).every(([key, v]) => value[key] === v) &&
      JSON.stringify(value) === event.detail.replace(/"(?:[^"\\]|\\.)*"|\s+/g, (s) => (s.startsWith('"') ? s : ""))
    );
  } catch {
    return false;
  }
}
export function safePath(path: string) {
  return (
    typeof path === "string" &&
    path.split("/").every((piece) => piece !== "" && piece !== "." && piece !== ".." && !/[\\\x00-\x1f]/.test(piece))
  );
}
