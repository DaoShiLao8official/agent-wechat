using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

namespace AgyHiddenLauncher
{
    internal static class Program
    {
        private const int JobObjectExtendedLimitInformation = 9;
        private const uint JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x2000;

        [StructLayout(LayoutKind.Sequential)]
        private struct JOBOBJECT_BASIC_LIMIT_INFORMATION
        {
            public long PerProcessUserTimeLimit;
            public long PerJobUserTimeLimit;
            public uint LimitFlags;
            public UIntPtr MinimumWorkingSetSize;
            public UIntPtr MaximumWorkingSetSize;
            public uint ActiveProcessLimit;
            public UIntPtr Affinity;
            public uint PriorityClass;
            public uint SchedulingClass;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct IO_COUNTERS
        {
            public ulong ReadOperationCount;
            public ulong WriteOperationCount;
            public ulong OtherOperationCount;
            public ulong ReadTransferCount;
            public ulong WriteTransferCount;
            public ulong OtherTransferCount;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct JOBOBJECT_EXTENDED_LIMIT_INFORMATION
        {
            public JOBOBJECT_BASIC_LIMIT_INFORMATION BasicLimitInformation;
            public IO_COUNTERS IoInfo;
            public UIntPtr ProcessMemoryLimit;
            public UIntPtr JobMemoryLimit;
            public UIntPtr PeakProcessMemoryUsed;
            public UIntPtr PeakJobMemoryUsed;
        }

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        private static extern IntPtr CreateJobObject(IntPtr lpJobAttributes, string lpName);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool SetInformationJobObject(
            IntPtr hJob,
            int infoType,
            IntPtr lpJobObjectInfo,
            uint cbJobObjectInfoLength);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool AssignProcessToJobObject(IntPtr hJob, IntPtr hProcess);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool CloseHandle(IntPtr hObject);

        private static IntPtr CreateKillOnCloseJob()
        {
            IntPtr job = CreateJobObject(IntPtr.Zero, null);
            if (job == IntPtr.Zero) return IntPtr.Zero;
            var info = new JOBOBJECT_EXTENDED_LIMIT_INFORMATION();
            info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
            int length = Marshal.SizeOf(typeof(JOBOBJECT_EXTENDED_LIMIT_INFORMATION));
            IntPtr ptr = Marshal.AllocHGlobal(length);
            try
            {
                Marshal.StructureToPtr(info, ptr, false);
                if (!SetInformationJobObject(job, JobObjectExtendedLimitInformation, ptr, (uint)length))
                {
                    CloseHandle(job);
                    return IntPtr.Zero;
                }
            }
            finally
            {
                Marshal.FreeHGlobal(ptr);
            }
            return job;
        }

        private static int ReadExact(Stream s, byte[] buf, int offset, int count)
        {
            int total = 0;
            while (total < count)
            {
                int n = s.Read(buf, offset + total, count - total);
                if (n <= 0) break;
                total += n;
            }
            return total;
        }

        private static bool TryReadInt32LE(Stream s, out int value)
        {
            byte[] b = new byte[4];
            if (ReadExact(s, b, 0, 4) != 4)
            {
                value = 0;
                return false;
            }
            value = b[0] | (b[1] << 8) | (b[2] << 16) | (b[3] << 24);
            return true;
        }

        private static string ReadLengthPrefixedString(Stream s)
        {
            int len;
            if (!TryReadInt32LE(s, out len) || len < 0 || len > 16 * 1024 * 1024)
            {
                throw new InvalidDataException("Invalid string length in launcher payload.");
            }
            if (len == 0) return string.Empty;
            byte[] buf = new byte[len];
            if (ReadExact(s, buf, 0, len) != len)
            {
                throw new EndOfStreamException("Unexpected EOF reading launcher payload.");
            }
            return Encoding.UTF8.GetString(buf);
        }

        private static string QuoteArg(string arg)
        {
            if (arg == null) return "\"\"";
            if (arg.Length == 0) return "\"\"";
            bool needsQuotes = false;
            for (int i = 0; i < arg.Length; i++)
            {
                char c = arg[i];
                if (c == ' ' || c == '\t' || c == '\n' || c == '\r' || c == '"')
                {
                    needsQuotes = true;
                    break;
                }
            }
            if (!needsQuotes) return arg;

            var sb = new StringBuilder(arg.Length + 8);
            sb.Append('"');
            int backslashes = 0;
            for (int i = 0; i < arg.Length; i++)
            {
                char c = arg[i];
                if (c == '\\')
                {
                    backslashes++;
                }
                else if (c == '"')
                {
                    sb.Append('\\', backslashes * 2 + 1);
                    sb.Append('"');
                    backslashes = 0;
                }
                else
                {
                    if (backslashes > 0)
                    {
                        sb.Append('\\', backslashes);
                        backslashes = 0;
                    }
                    sb.Append(c);
                }
            }
            if (backslashes > 0)
            {
                sb.Append('\\', backslashes * 2);
            }
            sb.Append('"');
            return sb.ToString();
        }

        private static void PumpStream(Stream src, Stream dst)
        {
            byte[] buf = new byte[8192];
            try
            {
                int n;
                while ((n = src.Read(buf, 0, buf.Length)) > 0)
                {
                    dst.Write(buf, 0, n);
                    dst.Flush();
                }
            }
            catch
            {
                // Ignore broken pipe when parent disconnects
            }
        }

        private static int Main()
        {
            Stream parentOut = Console.OpenStandardOutput();
            Stream parentErr = Console.OpenStandardError();
            IntPtr job = IntPtr.Zero;
            try
            {
                Stream parentIn = Console.OpenStandardInput();
                string cwd = ReadLengthPrefixedString(parentIn);
                string exe = ReadLengthPrefixedString(parentIn);
                int argc;
                if (!TryReadInt32LE(parentIn, out argc) || argc < 0 || argc > 10000)
                {
                    throw new InvalidDataException("Invalid arg count in launcher payload.");
                }
                var args = new List<string>(argc);
                for (int i = 0; i < argc; i++)
                {
                    args.Add(QuoteArg(ReadLengthPrefixedString(parentIn)));
                }

                var psi = new ProcessStartInfo
                {
                    FileName = exe,
                    Arguments = string.Join(" ", args.ToArray()),
                    UseShellExecute = false,
                    CreateNoWindow = true,
                    WindowStyle = ProcessWindowStyle.Hidden,
                    RedirectStandardInput = true,
                    RedirectStandardOutput = true,
                    RedirectStandardError = true,
                };
                if (!string.IsNullOrEmpty(cwd) && Directory.Exists(cwd))
                {
                    psi.WorkingDirectory = cwd;
                }

                job = CreateKillOnCloseJob();
                using (var proc = Process.Start(psi))
                {
                    if (proc == null)
                    {
                        byte[] msg = Encoding.UTF8.GetBytes("Failed to start process.\n");
                        parentErr.Write(msg, 0, msg.Length);
                        parentErr.Flush();
                        return -1;
                    }
                    if (job != IntPtr.Zero)
                    {
                        AssignProcessToJobObject(job, proc.Handle);
                    }
                    try
                    {
                        proc.StandardInput.Close();
                    }
                    catch
                    {
                        // ignore
                    }

                    var outThread = new Thread(() => PumpStream(proc.StandardOutput.BaseStream, parentOut))
                    {
                        IsBackground = true,
                    };
                    var errThread = new Thread(() => PumpStream(proc.StandardError.BaseStream, parentErr))
                    {
                        IsBackground = true,
                    };
                    outThread.Start();
                    errThread.Start();

                    proc.WaitForExit();
                    outThread.Join();
                    errThread.Join();
                    return proc.ExitCode;
                }
            }
            catch (Exception ex)
            {
                try
                {
                    byte[] msg = Encoding.UTF8.GetBytes(ex.Message + "\n");
                    parentErr.Write(msg, 0, msg.Length);
                    parentErr.Flush();
                }
                catch
                {
                    // ignore
                }
                return -1;
            }
            finally
            {
                if (job != IntPtr.Zero)
                {
                    CloseHandle(job);
                }
            }
        }
    }
}
