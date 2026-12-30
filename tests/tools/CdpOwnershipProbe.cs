using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;

public static class CdpOwnershipProbe
{
    [StructLayout(LayoutKind.Sequential)]
    public struct MIB_TCPROW_OWNER_PID
    {
        public uint dwState;
        public uint dwLocalAddr;
        public uint dwLocalPort;
        public uint dwRemoteAddr;
        public uint dwRemotePort;
        public uint dwOwningPid;
    }

    [DllImport("iphlpapi.dll", SetLastError = true)]
    static extern uint GetExtendedTcpTable(IntPtr pTcpTable, ref int pdwSize, bool bOrder, int ulAf, int tableClass, uint reserved);

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    public struct PROCESSENTRY32W
    {
        public uint dwSize;
        public uint cntUsage;
        public uint th32ProcessID;
        public IntPtr th32DefaultHeapID;
        public uint th32ModuleID;
        public uint cntThreads;
        public uint th32ParentProcessID;
        public int pcPriClassBase;
        public uint dwFlags;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 260)]
        public string szExeFile;
    }

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern IntPtr CreateToolhelp32Snapshot(uint flags, uint id);

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern bool Process32FirstW(IntPtr h, ref PROCESSENTRY32W e);

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern bool Process32NextW(IntPtr h, ref PROCESSENTRY32W e);

    [DllImport("kernel32.dll")]
    static extern bool CloseHandle(IntPtr h);

    public static void Main(string[] args)
    {
        int port = args.Length > 0 ? int.Parse(args[0]) : 0;
        var pids = new HashSet<uint>();
        int size = 0;
        GetExtendedTcpTable(IntPtr.Zero, ref size, true, 2, 3, 0);
        if (size <= 0) size = 65536;
        IntPtr buf = Marshal.AllocHGlobal(size);
        try
        {
            if (GetExtendedTcpTable(buf, ref size, true, 2, 3, 0) == 0)
            {
                int count = Marshal.ReadInt32(buf);
                int rowSize = Marshal.SizeOf(typeof(MIB_TCPROW_OWNER_PID));
                for (int i = 0; i < count; i++)
                {
                    IntPtr rowPtr = new IntPtr(buf.ToInt64() + 4 + (long)i * rowSize);
                    var row = (MIB_TCPROW_OWNER_PID)Marshal.PtrToStructure(rowPtr, typeof(MIB_TCPROW_OWNER_PID));
                    int lp = (int)(((row.dwLocalPort & 0xFF) << 8) | ((row.dwLocalPort >> 8) & 0xFF));
                    if (lp == port && row.dwOwningPid > 0) pids.Add(row.dwOwningPid);
                }
            }
        }
        finally { Marshal.FreeHGlobal(buf); }

        var pairs = new List<string>();
        IntPtr snap = CreateToolhelp32Snapshot(2, 0);
        if (snap != new IntPtr(-1))
        {
            try
            {
                var e = new PROCESSENTRY32W();
                e.dwSize = (uint)Marshal.SizeOf(typeof(PROCESSENTRY32W));
                if (Process32FirstW(snap, ref e))
                {
                    do { pairs.Add(e.th32ProcessID + ":" + e.th32ParentProcessID); }
                    while (Process32NextW(snap, ref e));
                }
            }
            finally { CloseHandle(snap); }
        }

        var pidList = new List<string>();
        foreach (uint p in pids) pidList.Add(p.ToString());
        var sb = new StringBuilder();
        sb.Append("{\"pids\":[").Append(string.Join(",", pidList.ToArray())).Append("],\"pairs\":\"");
        for (int i = 0; i < pairs.Count; i++) { if (i > 0) sb.Append(","); sb.Append(pairs[i]); }
        sb.Append("\"}");
        Console.OutputEncoding = Encoding.UTF8;
        Console.WriteLine(sb.ToString());
    }
}
