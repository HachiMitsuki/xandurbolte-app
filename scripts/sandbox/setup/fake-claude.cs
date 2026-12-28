// Stands in for claude.exe inside Windows Sandbox only. No network, no AI.
// remote-control refuses to start unless the folder is trusted and the question was answered, like the real one.
using System;
using System.IO;
using System.Text;
using System.Threading;

class Fake {
    static string Home { get { return Environment.GetFolderPath(Environment.SpecialFolder.UserProfile); } }
    static string Beside(string name) { return Path.Combine(AppDomain.CurrentDomain.BaseDirectory, name); }

    static bool Allowed() {
        string file = Path.Combine(Home, ".claude.json");
        if (!File.Exists(file)) return false;
        string text = File.ReadAllText(file, Encoding.UTF8).Replace(" ", "").Replace("\r", "").Replace("\n", "").Replace("\t", "");
        string folder = Environment.CurrentDirectory.Replace('\\', '/');
        int at = text.IndexOf("\"" + folder + "\":{", StringComparison.OrdinalIgnoreCase);
        if (at < 0) return false;
        int end = text.IndexOf('}', at);
        return text.IndexOf("\"hasTrustDialogAccepted\":true", at, end - at, StringComparison.Ordinal) > 0
            && text.Contains("\"remoteDialogSeen\":true");
    }

    static int Main(string[] args) {
        string line = string.Join(" ", args);
        if (line == "--version") { Console.WriteLine("2.1.358 (Claude Code)"); return 0; }
        if (line.StartsWith("auth status")) return File.Exists(Beside("logged-in")) ? 0 : 1;
        if (line.StartsWith("auth login")) { File.WriteAllText(Beside("logged-in"), "yes"); return 0; }
        if (line.StartsWith("mcp get")) return File.Exists(Beside("mcp")) ? 0 : 1;
        if (line.StartsWith("mcp add")) { File.WriteAllText(Beside("mcp"), "yes"); return 0; }
        if (line.StartsWith("mcp remove")) { File.Delete(Beside("mcp")); return 0; }
        if (line.StartsWith("remote-control --help")) {
            Console.WriteLine("--name <name> --spawn <mode> --capacity <n> --settings <file> --permission-mode <mode>");
            return 0;
        }
        if (line.StartsWith("remote-control")) {
            bool ok = Allowed();
            File.AppendAllText(Beside("window.log"), (ok ? "open " : "refused ") + Environment.CurrentDirectory + Environment.NewLine);
            if (!ok) return 1;
            Thread.Sleep(Timeout.Infinite);
        }
        if (line.StartsWith("-p") || line.Contains(" -p ")) {
            // The login probe carries --no-session-persistence. Everything else is a request.
            if (!line.Contains("--no-session-persistence")) File.AppendAllText(Beside("runs.log"), "run" + Environment.NewLine);
            Console.WriteLine("{\"result\":\"SETUP_CHECK_REPLY\",\"is_error\":false,\"session_id\":\"30000000-0000-4000-8000-000000000003\"}");
            return 0;
        }
        return 2;
    }
}
