// Sets env vars for a test (undefined = remove the var) and returns a function
// that puts back the values from before. One place for save/set/restore, so
// tests do not depend on what the developer's shell exports.
export function setEnv(vars: Record<string, string | undefined>): () => void {
  const saved = Object.keys(vars).map((name) => [name, process.env[name]] as const);
  apply(Object.entries(vars));
  return () => apply(saved);
}

function apply(entries: ReadonlyArray<readonly [string, string | undefined]>): void {
  for (const [name, value] of entries) {
    if (value === undefined) {
      delete process.env[name];
    } else {
      process.env[name] = value;
    }
  }
}
