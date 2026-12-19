export interface ParsedFlags {
  readonly values: ReadonlyMap<string, string>;
  readonly switches: ReadonlySet<string>;
}

/** Parses `--name value` and `--switch` flags. Throws on unknown flags, missing values or stray arguments. */
export function parseFlags(
  argv: readonly string[],
  spec: { readonly values: readonly string[]; readonly switches?: readonly string[] },
): ParsedFlags {
  const values = new Map<string, string>();
  const switches = new Set<string>();
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] ?? "";
    const name = arg.startsWith("--") ? arg.slice(2) : undefined;
    if (name === undefined) throw new Error(`unexpected argument: ${arg}`);
    if (spec.switches?.includes(name)) {
      switches.add(name);
      continue;
    }
    if (!spec.values.includes(name)) throw new Error(`unknown flag: ${arg}`);
    const value = argv[i + 1];
    if (value === undefined || value.startsWith("--")) throw new Error(`${arg} needs a value`);
    values.set(name, value);
    i++;
  }
  return { values, switches };
}

export function requireFlag(flags: ParsedFlags, name: string): string {
  const value = flags.values.get(name);
  if (value === undefined) throw new Error(`--${name} is required`);
  return value;
}

export function nonNegativeInt(flags: ParsedFlags, name: string, fallback: number): number {
  const raw = flags.values.get(name);
  if (raw === undefined) return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 0) throw new Error(`--${name} must be a non-negative integer, got ${raw}`);
  return value;
}
