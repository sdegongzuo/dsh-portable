using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Text.RegularExpressions;
using System.Windows.Forms;
using Microsoft.Win32;

internal static partial class PortableLauncher
{
    [STAThread]
    private static int Main(string[] args)
    {
        try
        {
            var root = AppDomain.CurrentDomain.BaseDirectory;
            var app = Path.Combine(root, "app");
            var exe = Path.Combine(app, DesktopExecutable);
            if (!File.Exists(exe)) throw new FileNotFoundException("找不到桌面程序，请将整个便携包解压到同一目录。", exe);

            // 便携版不再携带 Node/Python/pnpm 运行时；正常双击启动前先检查系统环境，给出可操作的缺件提示。
            // 探针/脚本带参数启动时跳过，避免阻塞自动化。
            if (args.Length == 0 && Environment.GetEnvironmentVariable("DSH_SKIP_ENV_CHECK") != "1")
            {
                var missing = CheckEnvironment();
                if (missing.Count > 0)
                {
                    var message = "便携版不再内置 Node.js、Python 与 pnpm，启动前需要系统环境：\n\n- "
                        + string.Join("\n- ", missing.ToArray())
                        + "\n\n请安装并确保 node、python、pnpm 都在 PATH 中，安装 Python 包后重新启动。\n"
                        + "点击「确定」仍要继续启动（脚本/Office 功能可能不可用），点击「取消」退出。";
                    var answer = MessageBox.Show(message, "DeepSeek Harness 缺少运行环境", MessageBoxButtons.OKCancel, MessageBoxIcon.Warning);
                    if (answer != DialogResult.OK) return 1;
                }
            }

            var start = new ProcessStartInfo(exe, string.Join(" ", args.Select(QuoteArgument)))
            {
                UseShellExecute = false,
                WorkingDirectory = app,
            };
            // .NET Framework 会在首次读取 EnvironmentVariables 时添加继承项，遇到大小写重复键会抛异常。
            // 先在启动器进程内移除重复项，再把 Windows 原本查到的值交给子进程。
            var duplicates = Environment.GetEnvironmentVariables().Keys.Cast<string>()
                .GroupBy(name => name, StringComparer.OrdinalIgnoreCase)
                .Where(group => group.Skip(1).Any())
                .ToArray();
            var inheritedValues = duplicates.ToDictionary(group => group.Key,
                group => Environment.GetEnvironmentVariable(group.Key) ?? "");
            foreach (var name in duplicates.SelectMany(group => group))
                Environment.SetEnvironmentVariable(name, null);
            var env = start.EnvironmentVariables;
            foreach (var entry in inheritedValues) env[entry.Key] = entry.Value;
            env.Remove("ELECTRON_RUN_AS_NODE");
            env.Remove("NODE_OPTIONS");
            env["PATH"] = Environment.SystemDirectory + ";" + env["PATH"];
            env["DSH_HOME"] = Directory.CreateDirectory(Path.Combine(root, "home")).FullName;

            var proxyFile = Path.Combine(root, "proxy.txt");
            var proxy = File.Exists(proxyFile) ? File.ReadLines(proxyFile).FirstOrDefault() : null;
            proxy = string.IsNullOrWhiteSpace(proxy) ? ReadSystemProxy() : proxy.Trim();
            if (proxy != null) env["HTTPS_PROXY"] = env["HTTP_PROXY"] = proxy;
            env["NO_PROXY"] = DirectHosts;
            env["GROK_BUILD_CLIENT_VERSION"] = "1.0.13";

            using (Process.Start(start)) { }
            return 0;
        }
        catch (Exception error)
        {
            MessageBox.Show(error.Message, "DeepSeek Harness 无法启动", MessageBoxButtons.OK, MessageBoxIcon.Error);
            return 1;
        }
    }

    private static string ReadSystemProxy()
    {
        using (var settings = Registry.CurrentUser.OpenSubKey(@"Software\Microsoft\Windows\CurrentVersion\Internet Settings"))
        {
            if (settings == null || !Equals(settings.GetValue("ProxyEnable"), 1)) return null;
            var server = settings.GetValue("ProxyServer") as string;
            if (server == null || !Regex.IsMatch(server.Trim(), @"^(?:[^\s=:;/]+|\[[0-9a-fA-F:]+\]):\d+$")) return null;
            return "http://" + server.Trim();
        }
    }

    private const string PythonCheckScript =
        "import importlib.util; "
        + "mods={'openpyxl':'openpyxl','python-docx':'docx','python-pptx':'pptx','Pillow':'PIL','lxml':'lxml','XlsxWriter':'xlsxwriter','pypdf':'pypdf','numpy':'numpy','pandas':'pandas'}; "
        + "missing=[p for p,m in mods.items() if importlib.util.find_spec(m) is None]; print(','.join(missing))";

    private static List<string> CheckEnvironment()
    {
        var missing = new List<string>();
        if (!CommandAvailable("where.exe", "node")) missing.Add("Node.js（未找到 node 命令；请安装 Node.js 并加入 PATH）");
        if (!CommandAvailable("where.exe", "pnpm")) missing.Add("pnpm（未找到 pnpm 命令；请安装 pnpm 并加入 PATH）");
        if (!CommandAvailable("where.exe", "python"))
        {
            missing.Add("Python 3（未找到 python 命令；请安装 Python 3 并加入 PATH）");
        }
        else
        {
            string output;
            string error;
            var exit = RunCommand("python", "-c \"" + PythonCheckScript + "\"", out output, out error);
            if (exit != 0)
            {
                missing.Add("Python 3（python 命令无法运行：" + FirstLine(error + "\n" + output) + "）");
            }
            else
            {
                var packages = output.Trim();
                if (packages.Length > 0)
                {
                    missing.Add("Python 包（缺少 " + packages
                        + "；安装命令：python -m pip install openpyxl python-docx python-pptx Pillow lxml XlsxWriter pypdf numpy pandas）");
                }
            }
        }
        return missing;
    }

    private static bool CommandAvailable(string command, string arguments)
    {
        try
        {
            using (var process = Process.Start(new ProcessStartInfo(command, arguments)
            {
                UseShellExecute = false,
                CreateNoWindow = true,
                RedirectStandardOutput = true,
                RedirectStandardError = true,
            }))
            {
                if (process == null) return false;
                var stdout = process.StandardOutput.ReadToEndAsync();
                var stderr = process.StandardError.ReadToEndAsync();
                if (!process.WaitForExit(10000))
                {
                    try { process.Kill(); } catch { }
                    return false;
                }
                stdout.Wait();
                stderr.Wait();
                return process.ExitCode == 0;
            }
        }
        catch
        {
            return false;
        }
    }

    private static int RunCommand(string command, string arguments, out string output, out string error)
    {
        output = "";
        error = "";
        try
        {
            using (var process = new Process())
            {
                process.StartInfo = new ProcessStartInfo(command, arguments)
                {
                    UseShellExecute = false,
                    CreateNoWindow = true,
                    RedirectStandardOutput = true,
                    RedirectStandardError = true,
                };
                process.Start();
                var stdout = process.StandardOutput.ReadToEndAsync();
                var stderr = process.StandardError.ReadToEndAsync();
                if (!process.WaitForExit(15000))
                {
                    try { process.Kill(); } catch { }
                    return -1;
                }
                output = stdout.Result;
                error = stderr.Result;
                return process.ExitCode;
            }
        }
        catch (Exception failure)
        {
            error = failure.Message;
            return -1;
        }
    }

    private static string FirstLine(string text)
    {
        var trimmed = (text ?? "").Trim();
        var index = trimmed.IndexOf('\n');
        return index < 0 ? trimmed : trimmed.Substring(0, index).Trim();
    }

    // Windows 参数中，双引号前和结束引号前的反斜杠需要转义。
    private static string QuoteArgument(string value)
    {
        return "\"" + Regex.Replace(value, @"(\\*)(""|\z)", match =>
            new string('\\', match.Groups[1].Length * 2) + (match.Groups[2].Length == 1 ? "\\\"" : "")) + "\"";
    }
}
