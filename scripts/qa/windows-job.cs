using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Text;
using Microsoft.Win32.SafeHandles;

// Keep the kernel handle; a saved PID alone does not grant permission to stop a process.
public sealed class QaJob : IDisposable
{
    [StructLayout(LayoutKind.Sequential)]
    private struct BasicLimits
    {
        public long ProcessTime, JobTime;
        public uint Flags;
        public UIntPtr MinWorkingSet, MaxWorkingSet;
        public uint ActiveProcesses;
        public UIntPtr Affinity;
        public uint PriorityClass, SchedulingClass;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct Limits
    {
        public BasicLimits Basic;
        public ulong ReadOperations, WriteOperations, OtherOperations, ReadBytes, WriteBytes, OtherBytes;
        public UIntPtr ProcessMemory, JobMemory, PeakProcessMemory, PeakJobMemory;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct Startup
    {
        public int Size;
        public IntPtr Reserved, Desktop, Title;
        public uint X, Y, XSize, YSize, Columns, Rows, Fill, Flags;
        public ushort ShowWindow, ReservedSize;
        public IntPtr ReservedBytes, Input, Output, Error;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct ProcessInfo
    {
        public IntPtr Process, Thread;
        public uint ProcessId, ThreadId;
    }

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern SafeFileHandle CreateJobObject(IntPtr attributes, string name);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool SetInformationJobObject(SafeFileHandle job, int type, ref Limits data, int length);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool QueryInformationJobObject(SafeFileHandle job, int type, byte[] data, int length, IntPtr returnedLength);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern bool CreateProcess(string application, StringBuilder command, IntPtr processAttributes,
        IntPtr threadAttributes, bool inheritHandles, uint flags, IntPtr environment, string directory,
        ref Startup startup, out ProcessInfo process);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool AssignProcessToJobObject(SafeFileHandle job, IntPtr process);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern uint ResumeThread(IntPtr thread);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool TerminateProcess(IntPtr process, uint code);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool TerminateJobObject(SafeFileHandle job, uint code);
    [DllImport("kernel32.dll")]
    private static extern bool CloseHandle(IntPtr handle);
    [DllImport("shell32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern IntPtr CommandLineToArgvW(string command, out int count);
    [DllImport("kernel32.dll")]
    private static extern IntPtr LocalFree(IntPtr memory);

    private readonly SafeFileHandle job;

    public QaJob()
    {
        job = CreateJobObject(IntPtr.Zero, null);
        var limits = new Limits();
        limits.Basic.Flags = 0x2000; // JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE; no breakaway.
        if (job.IsInvalid || !SetInformationJobObject(job, 9, ref limits, Marshal.SizeOf(typeof(Limits))))
        {
            var failure = new Win32Exception();
            job.Dispose();
            throw failure;
        }
    }

    public uint Start(string application, string directory, string[] arguments)
    {
        var startup = new Startup { Size = Marshal.SizeOf(typeof(Startup)) };
        var command = new StringBuilder(Quote(application));
        foreach (var argument in arguments) command.Append(' ').Append(Quote(argument));
        ProcessInfo process;
        // A Portable wrapper must join before it can create its Electron child.
        const uint createSuspended = 0x00000004, createNoWindow = 0x08000000;
        if (!CreateProcess(application, command, IntPtr.Zero, IntPtr.Zero, false,
            createSuspended | createNoWindow, IntPtr.Zero, directory, ref startup, out process))
            throw new Win32Exception();
        try
        {
            if (!AssignProcessToJobObject(job, process.Process) || ResumeThread(process.Thread) == uint.MaxValue)
            {
                var failure = new Win32Exception();
                TerminateProcess(process.Process, 1);
                throw failure;
            }
            return process.ProcessId;
        }
        finally
        {
            CloseHandle(process.Thread);
            CloseHandle(process.Process);
        }
    }

    private static string Quote(string value)
    {
        var quoted = new StringBuilder("\"");
        var slashes = 0;
        foreach (var ch in value)
        {
            if (ch == '\\') { slashes++; continue; }
            quoted.Append('\\', ch == '"' ? slashes * 2 + 1 : slashes).Append(ch);
            slashes = 0;
        }
        return quoted.Append('\\', slashes * 2).Append('"').ToString();
    }

    public static string[] Arguments(string command)
    {
        int count;
        var argv = CommandLineToArgvW(command, out count);
        if (argv == IntPtr.Zero) throw new Win32Exception();
        try
        {
            var result = new string[count];
            for (var index = 0; index < count; index++)
                result[index] = Marshal.PtrToStringUni(Marshal.ReadIntPtr(argv, index * IntPtr.Size));
            return result;
        }
        finally { LocalFree(argv); }
    }

    public int[] Pids()
    {
        var data = new byte[8 + 1024 * IntPtr.Size];
        if (!QueryInformationJobObject(job, 3, data, data.Length, IntPtr.Zero)) throw new Win32Exception();
        var pids = new int[BitConverter.ToInt32(data, 4)];
        for (var index = 0; index < pids.Length; index++)
            pids[index] = BitConverter.ToInt32(data, 8 + index * IntPtr.Size);
        return pids;
    }

    public void Stop()
    {
        if (!TerminateJobObject(job, 1)) throw new Win32Exception();
    }

    public void Dispose() { job.Dispose(); }
}
