using System;
using System.IO;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using Microsoft.Win32.SafeHandles;

// Without a target the inbox compiler opts into legacy path handling,
// which rejects the extended-length paths returned by path.toNamespacedPath.
[assembly: System.Runtime.Versioning.TargetFramework(".NETFramework,Version=v4.8")]

public static class SwarmAccess {
  [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
  static extern SafeFileHandle CreateFileW(string name, uint access, uint share,
    IntPtr security, uint creation, uint flags, IntPtr template);

  static string Block(int code, string file) {
    return code + ":" + Convert.ToBase64String(System.Text.Encoding.UTF8.GetBytes(file));
  }

  static string Removal(string root) {
    var pending = new Stack<string>();
    var issues = new List<string>();
    pending.Push(root);
    while (pending.Count > 0 && issues.Count < 8) {
      var file = pending.Pop();
      try {
        using (var h = CreateFileW(file, 0x10000, 7, IntPtr.Zero, 3, 0x02200000, IntPtr.Zero)) {
          if (h.IsInvalid) issues.Add(Block(Marshal.GetLastWin32Error(), file));
          var attrs = File.GetAttributes(file);
          if ((attrs & FileAttributes.ReparsePoint) != 0) {
            if (file == root) issues.Add(Block(4390, file));
            continue;
          }
          if ((attrs & FileAttributes.Directory) != 0)
            foreach (string child in Directory.EnumerateFileSystemEntries(file)) pending.Push(child);
        }
      } catch (Exception e) {
        var problem = Block(e.HResult & 65535, file);
        if (!issues.Contains(problem)) issues.Add(problem);
      }
    }
    return issues.Count == 0 ? "OK" : String.Join("|", issues);
  }

  static int OpenError(string path, uint mask) {
    using (var h = CreateFileW(path, mask, 7, IntPtr.Zero, 3, 0x02200000, IntPtr.Zero))
      return h.IsInvalid ? Marshal.GetLastWin32Error() : 0;
  }

  static string Decode(string encoded) {
    return System.Text.Encoding.UTF8.GetString(Convert.FromBase64String(encoded));
  }

  // Check only existing handles. Never change permissions, set a deletion
  // disposition, or follow the target of a reparse point for removal.
  public static void Main() {
    Console.WriteLine("READY");
    string line;
    while ((line = Console.ReadLine()) != null) {
      int end = line.IndexOf(':', 2);
      if (end < 3) throw new InvalidDataException("Missing access request id");
      string tag = line.Substring(2, end - 1);
      string payload = line.Substring(end + 1);
      if (line.StartsWith("R:")) {
        Console.WriteLine(tag + Removal(Decode(payload)));
      } else if (line.StartsWith("D:")) {
        var codes = new List<int>();
        foreach (var encoded in payload.Split('|')) {
          var path = Decode(encoded);
          codes.Add(OpenError(path, 0x60000)); // READ_CONTROL | WRITE_DAC
          codes.Add(OpenError(path, 0x00002)); // FILE_ADD_FILE
        }
        Console.WriteLine(tag + String.Join(" ", codes));
      } else {
        throw new InvalidDataException("Invalid access request");
      }
    }
  }
}
