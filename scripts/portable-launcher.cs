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

            // 便携版只随包 Office Python 运行时，Node.js/pnpm 使用系统环境；双击启动前先检查系统命令，给出可操作的缺件提示。
            // 探针/脚本带参数启动时跳过，避免阻塞自动化。
            if (args.Length == 0 && Environment.GetEnvironmentVariable("DSH_SKIP_ENV_CHECK") != "1")
            {
                var missing = CheckEnvironment();
                if (missing.Count > 0)
                {
                    var message = "便携版不再内置 Node.js 与 pnpm（Office Python 随包提供），启动前需要系统环境：\n\n- "
                        + string.Join("\n- ", missing.ToArray())
                        + "\n\n请安装并确保 node、pnpm 都在 PATH 中后重新启动。\n"
                        + "点击「确定」仍要继续启动（脚本功能可能不可用），点击「取消」退出。";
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
            var proxy = File.Exists(proxyFile) ? ReadProxyFromFile(proxyFile) : null;
            if (proxy == null) proxy = ReadSystemProxy();
            if (proxy != null)
            {
                string error;
                if (!IsValidProxyUrl(proxy, out error))
                    throw new InvalidOperationException("代理地址无效（fail-closed，拒绝启动）：" + error);
                SetCanonicalEnv(env, "HTTPS_PROXY", proxy);
                SetCanonicalEnv(env, "HTTP_PROXY", proxy);
                // 去掉冲突的小写 all_proxy，避免 socks/http 客户端优先读它绕过上面的 HTTP(S)_PROXY。
                SetCanonicalEnv(env, "ALL_PROXY", null);
            }
            SetCanonicalEnv(env, "NO_PROXY", DirectHosts);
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

    private static string ReadProxyFromFile(string proxyFile)
    {
        // 跳过空白行与 # 开头的注释行，取第一个非空非注释行并 trim。
        foreach (var line in File.ReadLines(proxyFile))
        {
            var trimmed = line.Trim();
            if (trimmed.Length == 0 || trimmed.StartsWith("#")) continue;
            return trimmed;
        }
        return null;
    }

    private static bool IsValidProxyUrl(string proxy, out string error)
    {
        Uri uri;
        if (!Uri.TryCreate(proxy, UriKind.Absolute, out uri) || string.IsNullOrEmpty(uri.Host))
        {
            error = "不是合法的绝对 URL：" + proxy;
            return false;
        }
        if (uri.Scheme != "http" && uri.Scheme != "https" && uri.Scheme != "socks5" && uri.Scheme != "socks5h")
        {
            error = "仅支持 http/https/socks5/socks5h，实际 scheme 为 " + uri.Scheme;
            return false;
        }
        if (Regex.IsMatch(proxy, @"\s"))
        {
            error = "URL 内含空白字符：" + proxy;
            return false;
        }
        error = null;
        return true;
    }

    private static void SetCanonicalEnv(System.Collections.Specialized.StringDictionary env, string canonicalKey, string value)
    {
        // 显式移除所有大小写变体（如 http_proxy/HTTP_PROXY），避免字典双键或旧值残留歧义。
        var matchingKeys = env.Keys.Cast<string>()
            .Where(key => string.Equals(key, canonicalKey, StringComparison.OrdinalIgnoreCase))
            .ToArray();
        foreach (var key in matchingKeys) env.Remove(key);
        if (value != null) env.Add(canonicalKey, value);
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

    private static List<string> CheckEnvironment()
    {
        var missing = new List<string>();
        var whereExe = Path.Combine(Environment.SystemDirectory, "where.exe");
        if (!CommandAvailable(whereExe, "node")) missing.Add("Node.js（未找到 node 命令；请安装 Node.js 并加入 PATH）");
        if (!CommandAvailable(whereExe, "pnpm")) missing.Add("pnpm（未找到 pnpm 命令；请安装 pnpm 并加入 PATH）");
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

    // Windows 参数中，双引号前和结束引号前的反斜杠需要转义。
    private static string QuoteArgument(string value)
    {
        return "\"" + Regex.Replace(value, @"(\\*)(""|\z)", match =>
            new string('\\', match.Groups[1].Length * 2) + (match.Groups[2].Length == 1 ? "\\\"" : "")) + "\"";
    }
}
