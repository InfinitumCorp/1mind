// Turns Conjure engine events into lines of the job log shown in the console.

/** onEvent handler writing to a job's log(line, level). Errors are logged by the job itself. */
export function conjureEvents(log) {
  return (e) => {
    if (!e || e.type === "error") return;
    // A warning is a problem the user must not miss: its own level, one line, whole message.
    if (e.type === "warning") return log(`⚠ ${String(e.message ?? "warning").replace(/\s+/g, " ")}`, "warn");
    const { type, workspace, manifest, ...rest } = e;
    const bits = Object.entries(rest).filter(([, v]) => v !== undefined && typeof v !== "object").map(([k, v]) => `${k}=${String(v).slice(0, 300)}`);
    log(`[${type}] ${bits.join(" ")}`);
    if (type === "done" && manifest) log(`verified=${manifest.verification?.ok} files=${manifest.files?.length ?? "?"} cost=$${manifest.costUsd ?? 0}`);
  };
}
