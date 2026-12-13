// Turns Conjure engine events into lines of the job log shown in the console.

// Longest run of streamed text held back while waiting for a newline; under the job log's line cap.
const MAX_TEXT_LINE = 1000;

/**
 * onEvent handler writing to a job's log(line, level). Errors are logged by the job itself.
 * Streamed text arrives as many small deltas; logging each one would push everything else out of
 * the job log, so they are joined into lines. The engine ends every run with a done, error or
 * cancelled event, which writes out whatever is still buffered.
 */
export function conjureEvents(log) {
  let text = "";
  let phase = "";
  const write = (line) => {
    if (line.trim()) log(`[${phase}] ${line}`);
  };
  const flush = () => {
    write(text);
    text = "";
  };
  const addText = (e) => {
    const next = e.phase ?? "text";
    if (next !== phase) flush();
    phase = next;
    const lines = (text + String(e.text ?? "")).split(/\r?\n/);
    text = lines.pop();
    for (let line of [...lines, null]) {
      // null stands for the unfinished last line: only its full-length pieces are written now.
      let rest = line ?? text;
      while (rest.length > MAX_TEXT_LINE) {
        // Do not cut an emoji or other surrogate pair in half.
        const cut = /[\uD800-\uDBFF]/.test(rest[MAX_TEXT_LINE - 1]) ? MAX_TEXT_LINE - 1 : MAX_TEXT_LINE;
        write(rest.slice(0, cut));
        rest = rest.slice(cut);
      }
      if (line === null) text = rest;
      else write(rest);
    }
  };
  return (e) => {
    if (!e) return;
    if (e.type === "text") return addText(e);
    flush();
    if (e.type === "error") return;
    // A warning is a problem the user must not miss: its own level, one line, whole message.
    if (e.type === "warning") return log(`⚠ ${String(e.message ?? "warning").replace(/\s+/g, " ")}`, "warn");
    const { type, workspace, manifest, ...rest } = e;
    const bits = Object.entries(rest).filter(([, v]) => v !== undefined && typeof v !== "object").map(([k, v]) => `${k}=${String(v).slice(0, 300)}`);
    log(`[${type}] ${bits.join(" ")}`);
    if (type === "done" && manifest) log(`verified=${manifest.verification?.ok} files=${manifest.files?.length ?? "?"} cost=$${manifest.costUsd ?? 0}`);
  };
}
