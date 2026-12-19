import { execFile } from "node:child_process";
import path from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);

// Node's fs.access(W_OK) does not check whether sandbox setup can update the DACL.
// Sandbox refresh and adding a file are distinct rights. Check each by opening
// the existing directory, without writing a test file or changing its ACL.
const probe = String.raw`
$ErrorActionPreference = 'Stop'
$env:PSModulePath = [IO.Path]::Combine($PSHOME, 'Modules')
Add-Type -Name DirectoryAccess -Namespace Swarm -MemberDefinition @'
[System.Runtime.InteropServices.DllImport("kernel32.dll", CharSet=System.Runtime.InteropServices.CharSet.Unicode, SetLastError=true)]
static extern Microsoft.Win32.SafeHandles.SafeFileHandle CreateFileW(
    string name, uint access, uint share, IntPtr security, uint creation, uint flags, IntPtr template);

public static int Check(string path, uint access) {
    const uint OPEN_EXISTING = 3, BACKUP_SEMANTICS = 0x02000000, OPEN_REPARSE_POINT = 0x00200000;
    using (var handle = CreateFileW(path, access, 7, IntPtr.Zero,
        OPEN_EXISTING, BACKUP_SEMANTICS | OPEN_REPARSE_POINT, IntPtr.Zero)) {
        return handle.IsInvalid ? System.Runtime.InteropServices.Marshal.GetLastWin32Error() : 0;
    }
}
'@
foreach ($entry in ($env:SWARM_ROOTS_JSON | ConvertFrom-Json)) {
    [Swarm.DirectoryAccess]::Check($entry, 0x60000) # READ_CONTROL | WRITE_DAC
    [Swarm.DirectoryAccess]::Check($entry, 0x00002) # FILE_ADD_FILE
}
`;

export async function probeDirectoryAccess(roots: string[]) {
  const systemRoot = process.env.SystemRoot;
  if (!systemRoot || !path.isAbsolute(systemRoot)) throw Error("Missing Windows SystemRoot");
  const exe = path.join(systemRoot, "System32/WindowsPowerShell/v1.0/powershell.exe");
  const { stdout } = await run(exe, ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", probe], {
    env: { ...process.env, SWARM_ROOTS_JSON: JSON.stringify(roots) },
    timeout: 15000,
    windowsHide: true
  });
  const codes = stdout.trim().split(/\s+/);
  const checks = ["WRITE_DAC", "FILE_ADD_FILE"] as const;
  if (codes.length !== roots.length * checks.length || codes.some((code) => !/^\d+$/.test(code))) {
    throw Error("Invalid response from Windows directory access probe");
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
