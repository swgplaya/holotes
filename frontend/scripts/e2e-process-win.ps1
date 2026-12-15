# SPDX-License-Identifier: AGPL-3.0-only
# SPDX-FileCopyrightText: 2026 swgplaya

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
try {
    $clock = [Diagnostics.Stopwatch]::StartNew()
    $request = $env:HOLOTES_PROCESS_REQUEST | ConvertFrom-Json
    Remove-Item Env:HOLOTES_PROCESS_REQUEST
    $source = @'
using System;
using System.ComponentModel;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Threading;

public static class HolotesProcessJob {
    [StructLayout(LayoutKind.Sequential)]
    struct BasicLimits {
        public long ProcessTime, JobTime;
        public uint Flags;
        public UIntPtr MinWorkingSet, MaxWorkingSet;
        public uint ActiveProcesses;
        public UIntPtr Affinity;
        public uint PriorityClass, SchedulingClass;
    }

    [StructLayout(LayoutKind.Sequential)]
    struct ExtendedLimits {
        public BasicLimits Basic;
        public ulong ReadOps, WriteOps, OtherOps, ReadBytes, WriteBytes, OtherBytes;
        public UIntPtr ProcessMemory, JobMemory, PeakProcessMemory, PeakJobMemory;
    }

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern IntPtr CreateJobObject(IntPtr attributes, IntPtr name);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool SetInformationJobObject(IntPtr job, int type, ref ExtendedLimits data, uint length);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);

    public static void OwnTree(int parentId) {
        var job = CreateJobObject(IntPtr.Zero, IntPtr.Zero);
        var limits = new ExtendedLimits();
        limits.Basic.Flags = 0x2000; // JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
        if (job == IntPtr.Zero ||
            !SetInformationJobObject(job, 9, ref limits, (uint)Marshal.SizeOf(limits)) ||
            !AssignProcessToJobObject(job, Process.GetCurrentProcess().Handle)) {
            throw new Win32Exception(Marshal.GetLastWin32Error());
        }
        // The helper alone holds the non-inheritable Job handle until it exits.
        var parent = Process.GetProcessById(parentId);
        var watchdog = new Thread(() => {
            parent.WaitForExit();
            Environment.Exit(125);
        });
        watchdog.IsBackground = true;
        watchdog.Start();
    }
}
'@
    if ($request.prepare) {
        if ([IO.Path]::GetDirectoryName($request.prepare) -cne $env:HOLOTES_OWNED_BARRIER_DIR -or
            ([IO.File]::GetAttributes($env:HOLOTES_OWNED_BARRIER_DIR) -band [IO.FileAttributes]::ReparsePoint) -or
            [IO.Directory]::GetFileSystemEntries($env:HOLOTES_OWNED_BARRIER_DIR).Length -ne 0) {
            throw 'Unexpected launcher directory'
        }
        $env:TEMP = $env:TMP = $env:HOLOTES_OWNED_BARRIER_DIR
        Add-Type -TypeDefinition $source -OutputAssembly $request.prepare -OutputType Library
        $bytes = [IO.File]::ReadAllBytes($request.prepare)
        [Console]::WriteLine([Convert]::ToBase64String([Security.Cryptography.SHA256]::Create().ComputeHash($bytes)))
        exit 0
    }
    if ($request.cache) {
        # Load the exact bytes verified against the controller's in-memory pin.
        $bytes = [IO.File]::ReadAllBytes($request.cache.path)
        $digest = [Security.Cryptography.SHA256]::Create().ComputeHash($bytes)
        if ([Convert]::ToBase64String($digest) -cne $request.cache.digest) { throw 'Launcher changed' }
        $null = [Reflection.Assembly]::Load($bytes)
    } else {
        # Standalone callers without a runner-owned workspace.
        Add-Type -TypeDefinition $source
    }
    [HolotesProcessJob]::OwnTree([int]$request.parent)
    # Windows argv quoting for ProcessStartInfo.Arguments on .NET Framework.
    $arguments = foreach ($argument in $request.args) {
        '"' + ([string]$argument -replace '(\\*)"', '$1$1\"' -replace '(\\+)$', '$1$1') + '"'
    }
    $info = [Diagnostics.ProcessStartInfo]::new([string]$request.executable, ($arguments -join ' '))
    $info.UseShellExecute = $false
    if ($request.timing) {
        $trace = [IO.StreamWriter]::new([IO.File]::Open($request.timing, 'CreateNew', 'Write', 'Read'))
        $trace.AutoFlush = $true
    }
    $before = $clock.ElapsedMilliseconds
    $child = [Diagnostics.Process]::Start($info)
    $started = $clock.ElapsedMilliseconds
    if ($trace) { $trace.WriteLine("$before $started") }
    $child.WaitForExit()
    if ($trace) {
        $trace.WriteLine($clock.ElapsedMilliseconds)
        $trace.Dispose()
    }
    exit $child.ExitCode
} catch {
    [Console]::Error.WriteLine(('Windows job launcher failed ({0})' -f $_.Exception.GetBaseException().GetType().Name))
    exit 125
}
