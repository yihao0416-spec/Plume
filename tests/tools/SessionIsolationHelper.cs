using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;

namespace PlumeTests
{
    /// <summary>
    /// Read-only session identity and SID lookup probe.
    /// Never opens, writes, or queries the clipboard, and never modifies the registry or filesystem.
    /// </summary>
    public static class SessionIsolationHelper
    {
        [DllImport("kernel32.dll")]
        private static extern IntPtr GetCurrentProcess();

        [DllImport("kernel32.dll")]
        private static extern uint GetCurrentProcessId();

        [DllImport("advapi32.dll", SetLastError = true)]
        private static extern bool OpenProcessToken(IntPtr processHandle, uint desiredAccess, out IntPtr tokenHandle);

        [DllImport("advapi32.dll", SetLastError = true)]
        private static extern bool GetTokenInformation(IntPtr tokenHandle, int tokenInformationClass, IntPtr tokenInformation, int tokenInformationLength, out int returnLength);

        [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        private static extern bool ConvertSidToStringSid(IntPtr sid, out IntPtr stringSid);

        [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        private static extern bool LookupAccountNameW(string lpSystemName, string lpAccountName, IntPtr sid, ref uint cbSid, StringBuilder referencedDomainName, ref uint cbReferencedDomainName, out int peUse);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool ProcessIdToSessionId(uint processId, out uint sessionId);

        [DllImport("kernel32.dll")]
        private static extern uint WTSGetActiveConsoleSessionId();

        [DllImport("kernel32.dll")]
        private static extern IntPtr LocalFree(IntPtr hMem);

        [DllImport("kernel32.dll")]
        private static extern bool CloseHandle(IntPtr hObject);

        [DllImport("user32.dll")]
        private static extern IntPtr GetProcessWindowStation();

        [DllImport("user32.dll", SetLastError = true)]
        private static extern IntPtr OpenInputDesktop(uint dwFlags, bool fInherit, uint dwDesiredAccess);

        [DllImport("user32.dll", SetLastError = true)]
        private static extern bool CloseDesktop(IntPtr hDesktop);

        [DllImport("user32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
        private static extern bool GetUserObjectInformationW(IntPtr hObj, int nIndex, IntPtr pvInfo, int nLength, out int lpnLengthNeeded);

        [StructLayout(LayoutKind.Sequential)]
        private struct WTS_SESSION_INFO
        {
            public uint SessionId;
            public IntPtr pWinStationName;
            public int State;
        }

        [DllImport("wtsapi32.dll", SetLastError = true)]
        private static extern bool WTSEnumerateSessionsW(IntPtr hServer, int Reserved, int Version, out IntPtr ppSessionInfo, out int pCount);

        [DllImport("wtsapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
        private static extern bool WTSQuerySessionInformationW(IntPtr hServer, uint sessionId, int infoClass, out IntPtr ppBuffer, out int pBytesReturned);

        [DllImport("wtsapi32.dll")]
        private static extern void WTSFreeMemory(IntPtr pMemory);

        private static string Escape(string s)
        {
            return (s ?? "").Replace("\\", "\\\\").Replace("\"", "\\\"");
        }

        private static string ReadObjectName(IntPtr handle)
        {
            if (handle == IntPtr.Zero) return "";
            int needed;
            GetUserObjectInformationW(handle, 2, IntPtr.Zero, 0, out needed);
            if (needed <= 0 || needed > 4096) return "";
            IntPtr buf = Marshal.AllocHGlobal(needed + 8);
            try
            {
                int written;
                if (!GetUserObjectInformationW(handle, 2, buf, needed + 8, out written)) return "";
                return Marshal.PtrToStringUni(buf) ?? "";
            }
            finally
            {
                Marshal.FreeHGlobal(buf);
            }
        }

        private static string SidToString(IntPtr sid)
        {
            IntPtr strSid;
            if (!ConvertSidToStringSid(sid, out strSid)) return "";
            try { return Marshal.PtrToStringUni(strSid) ?? ""; }
            finally { LocalFree(strSid); }
        }

        private static string LookupSidForAccount(string account)
        {
            uint cbSid = 0, cbDom = 0;
            int use;
            LookupAccountNameW(null, account, IntPtr.Zero, ref cbSid, null, ref cbDom, out use);
            if (cbSid == 0) return "";
            IntPtr sid = Marshal.AllocHGlobal((int)cbSid);
            try
            {
                StringBuilder dom = new StringBuilder(cbDom > 0 ? (int)cbDom : 1);
                if (!LookupAccountNameW(null, account, sid, ref cbSid, dom, ref cbDom, out use)) return "";
                return SidToString(sid);
            }
            finally { Marshal.FreeHGlobal(sid); }
        }

        private static string GetSelfUserSid()
        {
            IntPtr token;
            string sid = "";
            if (OpenProcessToken(GetCurrentProcess(), 0x0008, out token))
            {
                try
                {
                    int len;
                    GetTokenInformation(token, 1, IntPtr.Zero, 0, out len);
                    if (len > 0)
                    {
                        IntPtr buf = Marshal.AllocHGlobal(len);
                        try
                        {
                            if (GetTokenInformation(token, 1, buf, len, out len))
                            {
                                sid = SidToString(Marshal.ReadIntPtr(buf));
                            }
                        }
                        finally { Marshal.FreeHGlobal(buf); }
                    }
                }
                finally { CloseHandle(token); }
            }
            return sid;
        }

        // Preserves API return status: returns false ONLY when WTSQuerySessionInformationW failed;
        // returns true with value="" when the call succeeded and the string is genuinely empty (e.g. local account with no domain).
        private static bool TryQuerySessionString(uint sessionId, int infoClass, out string value)
        {
            value = "";
            IntPtr buf;
            int bytes;
            bool ok = WTSQuerySessionInformationW(IntPtr.Zero, sessionId, infoClass, out buf, out bytes);
            if (!ok) return false;
            try
            {
                if (buf != IntPtr.Zero) value = Marshal.PtrToStringUni(buf) ?? "";
                return true;
            }
            finally { if (buf != IntPtr.Zero) WTSFreeMemory(buf); }
        }

        // Resolves the WTS login account to a SID. When WTS reports a logon domain (WTSDomainName), ONLY the exact
        // domain-qualified "DOMAIN\user" is resolved. Per Microsoft docs (LookupAccountNameW remarks), a failed
        // domain-qualified lookup MUST NOT be retried with the bare user name: Windows would silently resolve a
        // LOCAL account with the same name and misattribute it as the logged-on WTS account SID. Domain lookup
        // failures therefore fail closed (sid = "", source = "none"). A bare lookup is used only when WTS itself
        // reported no domain at all.
        private static void ResolveWtsLoginAccount(string user, string dom, bool userQuerySucceeded, bool domainQuerySucceeded, out string sid, out string source)
        {
            sid = "";
            source = "none";
            if (!userQuerySucceeded || !domainQuerySucceeded) return;
            if (string.IsNullOrEmpty(user)) return;
            string resolved;
            string kind;
            if (!string.IsNullOrEmpty(dom))
            {
                resolved = LookupSidForAccount(dom + "\\" + user);
                kind = "wts-domain-account-lookup";
            }
            else
            {
                // Bare lookup is permitted ONLY when WTSQuerySessionInformationW(WTSDomainName) succeeded
                // AND reported an empty domain string. Never reached on API failure (domainQuerySucceeded=false).
                resolved = LookupSidForAccount(user);
                kind = "wts-local-account-lookup";
            }
            if (!string.IsNullOrEmpty(resolved))
            {
                sid = resolved;
                source = kind;
            }
        }

        private static string ResolveWtsLoginJson(string user, string dom, bool userOk, bool domOk)
        {
            string sid;
            string source;
            ResolveWtsLoginAccount(user, dom, userOk, domOk, out sid, out source);
            return "{\"userOk\":" + (userOk ? "true" : "false") + ",\"domOk\":" + (domOk ? "true" : "false") + ",\"sid\":\"" + Escape(sid) + "\",\"source\":\"" + Escape(source) + "\"}";
        }

        private static string CollectSessionsJson()
        {
            IntPtr p;
            int count;
            List<string> items = new List<string>();
            if (WTSEnumerateSessionsW(IntPtr.Zero, 0, 1, out p, out count))
            {
                try
                {
                    int sz = Marshal.SizeOf(typeof(WTS_SESSION_INFO));
                    for (int i = 0; i < count; i++)
                    {
                        IntPtr cur = new IntPtr(p.ToInt64() + i * sz);
                        WTS_SESSION_INFO s = (WTS_SESSION_INFO)Marshal.PtrToStructure(cur, typeof(WTS_SESSION_INFO));
                        if (s.SessionId == 0) continue;
                        string user;
                        string dom;
                        bool userOk = TryQuerySessionString(s.SessionId, 5, out user); // WTSUserName
                        bool domOk = TryQuerySessionString(s.SessionId, 7, out dom);  // WTSDomainName
                        string full = user.Length > 0 ? (dom.Length > 0 ? (dom + "\\" + user) : user) : "";

                        // IMPORTANT: Session login identity comes SOLELY from the WTS login account
                        // (WTSUserName / WTSDomainName -> LookupAccountNameW). Process SIDs from process-enumeration structs
                        // only describe individual processes and can come from several accounts within one session,
                        // so they are NEVER used to infer the session's logged-on user (and the current process token
                        // is never used as backfill). If the login account cannot be resolved, userSid stays ""
                        // with userSidSource "none" so every downstream gate fails closed.
                        string sid;
                        string source;
                        ResolveWtsLoginAccount(user, dom, userOk, domOk, out sid, out source);

                        string ws;
                        bool wsOk = TryQuerySessionString(s.SessionId, 1, out ws); // WTSWinStationName
                        items.Add("{\"sessionId\":" + s.SessionId + ",\"state\":" + s.State + ",\"userName\":\"" + Escape(full) + "\",\"userSid\":\"" + Escape(sid) + "\",\"userSidSource\":\"" + Escape(source) + "\",\"wtsUserQueryOk\":" + (userOk ? "true" : "false") + ",\"wtsDomainQueryOk\":" + (domOk ? "true" : "false") + ",\"windowStation\":\"" + Escape(wsOk ? ws : "") + "\"}");
                    }
                }
                finally { WTSFreeMemory(p); }
            }
            return "[" + string.Join(",", items.ToArray()) + "]";
        }

        public static string CollectJson()
        {
            string sid = GetSelfUserSid();
            uint sessionId = 0;
            ProcessIdToSessionId(GetCurrentProcessId(), out sessionId);
            string winsta = ReadObjectName(GetProcessWindowStation());
            IntPtr inputDesktop = OpenInputDesktop(0, false, 0x0001);
            string desktop = "";
            if (inputDesktop != IntPtr.Zero)
            {
                desktop = ReadObjectName(inputDesktop);
                CloseDesktop(inputDesktop);
            }

            string userName = Environment.UserDomainName + "\\" + Environment.UserName;
            uint activeConsole = WTSGetActiveConsoleSessionId();
            return "{\"userName\":\"" + Escape(userName) + "\",\"userSid\":\"" + Escape(sid) + "\",\"computerName\":\"" + Escape(Environment.MachineName) + "\",\"sessionId\":" + sessionId + ",\"activeConsoleSessionId\":" + activeConsole +
                   ",\"windowStation\":\"" + Escape(winsta) + "\",\"inputDesktop\":\"" + Escape(desktop) + "\"}";
        }

        public static int Main(string[] args)
        {
            Console.OutputEncoding = Encoding.UTF8;
            if (args.Length >= 2 && args[0] == "--lookup-user")
            {
                Console.WriteLine(LookupSidForAccount(args[1]));
                return 0;
            }
            if (args.Length >= 1 && args[0] == "--sessions")
            {
                Console.WriteLine(CollectSessionsJson());
                return 0;
            }
            if (args.Length >= 3 && args[0] == "--resolve-login")
            {
                Console.WriteLine(ResolveWtsLoginJson(args[2], args[1], true, true));
                return 0;
            }
            if (args.Length >= 5 && args[0] == "--simulate-wts-login")
            {
                // Test-only CLI to simulate raw WTSQuerySessionInformationW outcomes without touching Win32 WTS:
                // args[1] = userQuerySucceeded ("0"/"1"), args[2] = domainQuerySucceeded ("0"/"1"), args[3] = dom, args[4] = user.
                bool uOk = args[1] == "1";
                bool dOk = args[2] == "1";
                Console.WriteLine(ResolveWtsLoginJson(args[4], args[3], uOk, dOk));
                return 0;
            }
            Console.WriteLine(CollectJson());
            return 0;
        }
    }
}
