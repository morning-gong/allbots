// A detached supervisor owns a kill-on-close Windows job for this turn. No shell interprets the command.
// Compile once per source revision, not once per launch: eight agents should not need eight C# compilers.
using System;
using System.ComponentModel;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Runtime.Serialization;
using System.Runtime.Serialization.Json;
using System.Text;

[DataContract]
internal sealed class Turn {
    [DataMember] public string program;
    [DataMember] public string arguments;
    [DataMember] public string cwd;
    [DataMember] public string exit;
}

internal static class Supervisor {
    [StructLayout(LayoutKind.Sequential)]
    private struct Limits {
        public long ProcessTime, JobTime;
        public uint Flags;
        public UIntPtr MinWorkingSet, MaxWorkingSet;
        public uint ActiveProcessLimit;
        public UIntPtr Affinity;
        public uint Priority, Scheduling;
    }
    [StructLayout(LayoutKind.Sequential)]
    private struct ExtendedLimits {
        public Limits Basic;
        public ulong ReadOperations, WriteOperations, OtherOperations, ReadBytes, WriteBytes, OtherBytes;
        public UIntPtr ProcessMemory, JobMemory, PeakProcessMemory, PeakJobMemory;
    }
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern IntPtr CreateJobObject(IntPtr attributes, string name);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool SetInformationJobObject(IntPtr job, int kind, ref ExtendedLimits limits, uint size);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
    [DllImport("kernel32.dll")]
    private static extern IntPtr GetCurrentProcess();

    // Not inherited by children, and intentionally left open until this supervisor exits (including forced exit).
    private static IntPtr job;
    private static void Own() {
        job = CreateJobObject(IntPtr.Zero, null);
        if (job == IntPtr.Zero) throw new Win32Exception();
        var limits = new ExtendedLimits();
        limits.Basic.Flags = 0x2000; // JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE; no breakaway
        if (!SetInformationJobObject(job, 9, ref limits, (uint)Marshal.SizeOf(limits))) throw new Win32Exception();
        if (!AssignProcessToJobObject(job, GetCurrentProcess())) throw new Win32Exception();
    }

    public static int Main(string[] args) {
        // A detached process has redirected handles, not a console whose code page it can change.
        Console.SetError(new StreamWriter(Console.OpenStandardError(), new UTF8Encoding(false)) { AutoFlush = true });
        Turn turn = null;
        int code = 127;
        try {
            using (var input = File.OpenRead(args[0]))
                turn = (Turn)new DataContractJsonSerializer(typeof(Turn)).ReadObject(input);
            Own(); // No provider can start unless its descendants will belong to the job.
            using (var child = Process.Start(new ProcessStartInfo {
                FileName = turn.program, Arguments = turn.arguments, WorkingDirectory = turn.cwd,
                // Redirecting stdin makes .NET explicitly pass the supervisor's stdout/stderr file handles to a
                // no-console child. Its stdin has always been EOF; adapters may create their own prompt pipe.
                UseShellExecute = false, CreateNoWindow = true, RedirectStandardInput = true
            })) {
                child.StandardInput.Close();
                child.WaitForExit();
                code = child.ExitCode;
            }
        } catch (Exception failure) {
            var native = failure as Win32Exception;
            Console.Error.WriteLine(native != null && native.NativeErrorCode == 206
                ? "命令行太长：Windows 命令行最多 32767 个字符。请把长提示词放入 Skill 或文件。"
                : failure.Message);
        }
        if (turn != null) {
            File.WriteAllText(turn.exit + ".tmp", code.ToString(System.Globalization.CultureInfo.InvariantCulture));
            File.Move(turn.exit + ".tmp", turn.exit);
        }
        return code;
    }
}

