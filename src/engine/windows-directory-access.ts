import { createAccessProbe } from "./windows-access.js";

const checkDirectories = createAccessProbe("D", 15_000, (stdout, count) => {
  const codes = stdout.trim().split(/\s+/);
  const checks = ["WRITE_DAC", "FILE_ADD_FILE"] as const;
  if (codes.length !== count * checks.length || codes.some((code) => !/^\d+$/.test(code))) {
    throw Error("Invalid Windows access response");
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
});

export async function probeDirectoryAccess(roots: string[]) {
  return roots.length ? checkDirectories(roots) : [];
}
