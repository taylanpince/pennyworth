// What a CLI token may do on the board (D-91). Its writes are a local agent's: app.ts marks each one on the
// server (cliMarker), and every check for the user's words refuses that mark. This list is the rest of the
// boundary: a token reads everything and writes only the board's own state and the user's tasks, never
// crew assignments, agents' instructions, recurring tasks, devices or settings.

/** The writes a CLI token may make: the board's own state and the user's tasks, never crew assignments or settings. */
export const CLI_WRITES: [string, RegExp][] = [
  ["POST", /^\/api\/issues$/],
  ["PATCH", /^\/api\/issues\/[^/]+$/],
  // Not merge: it rewrites the target's description from two tasks' texts (D-56), which is the user's call.
  ["POST", /^\/api\/issues\/[^/]+\/(?:comments|subtasks|parent|files|move|schedule)$/],
  ["PUT", /^\/api\/buckets\/[a-z]+$/],
  ["POST", /^\/api\/buckets\/today\/carried$/],
];
/** Fields of a task only the user changes on the board: who works on it, and on what engine. */
/** Labels too: `hands-off`, `needs-review`, `recurring` and the runner's label steer what runs on their own. */
export const CLI_REFUSED_FIELDS = ["assignee", "engine", "model", "effort", "secondEngine", "secondModel", "labelIds"];

/** Whether a CLI token may send this request: any read, and only the writes above. */
export function cliMayWrite(method: string, path: string): boolean {
  return method === "GET" || CLI_WRITES.some(([m, re]) => m === method && re.test(path));
}
