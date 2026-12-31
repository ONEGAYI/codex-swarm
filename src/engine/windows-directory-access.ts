import { createAccessProbe } from "./windows-access.js";

const checkDirectories = createAccessProbe("D", 15_000);

export async function probeDirectoryAccess(roots: string[]) {
  if (roots.length === 0) return [];
  const stdout = await checkDirectories(roots);
  const codes = stdout.trim().split(/\s+/);
  const checks = ["WRITE_DAC", "FILE_ADD_FILE"] as const;
  if (codes.length !== roots.length * checks.length || codes.some((code) => !/^\d+$/.test(code))) {
    throw Object.assign(Error("Invalid Windows access response"), { code: "EPROTO", phase: "reply" });
  }
  return codes.flatMap((code, i) =>
    Number(code)
      ? [
          {
            index: Math.floor(i / checks.length),
            access: checks[i % checks.length]!,
            error: Number(code)
          }
        ]
      : []
  );
}
