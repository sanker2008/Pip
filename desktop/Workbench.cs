using System;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Text.RegularExpressions;
using System.Threading.Tasks;
using System.Windows.Forms;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;

internal sealed class Workbench : Form
{
    readonly WebView2 web = new WebView2();
    readonly Label status = new Label();
    readonly Func<Task<string>> session;
    string address;
    bool failed;
    int generation;
    Task initialize;

    internal Workbench(Icon icon, Action settings, Action reconnect, Func<Task<string>> sessionProvider)
    {
        session = sessionProvider;
        Text = "Pip";
        Icon = icon;
        ClientSize = new Size(1160, 780);
        MinimumSize = new Size(720, 500);
        StartPosition = FormStartPosition.CenterScreen;
        var menu = new MenuStrip();
        var app = new ToolStripMenuItem("Pip");
        app.DropDownItems.Add("连接设置与设备…", null, (s,e) => settings());
        app.DropDownItems.Add("重新连接工作台", null, (s,e) => { address = null; failed = false; reconnect(); });
        menu.Items.Add(app);
        var content = new Panel { Dock = DockStyle.Fill, BackColor = Color.White };
        web.Dock = DockStyle.Fill;
        status.Dock = DockStyle.Fill;
        status.TextAlign = ContentAlignment.MiddleCenter;
        status.Text = "正在启动工作台…";
        status.Font = new Font("Microsoft YaHei UI", 11);
        content.Controls.Add(web);
        content.Controls.Add(status);
        Controls.Add(content);
        Controls.Add(menu);
        MainMenuStrip = menu;
    }

    private async Task InitializeBrowser()
    {
        var folder = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "Pip", "WebView2");
        var env = await CoreWebView2Environment.CreateAsync(null, folder);
        await web.EnsureCoreWebView2Async(env);
        var core = web.CoreWebView2;
        core.Settings.AreHostObjectsAllowed = false;
        core.Settings.IsWebMessageEnabled = false;
        core.NavigationStarting += (s, e) => {
            if (!SameOrigin(e.Uri)) { e.Cancel = true; if (e.IsUserInitiated) External(e.Uri); }
        };
        core.NewWindowRequested += (s, e) => {
            e.Handled = true;
            if (!e.IsUserInitiated) return;
            if (SameOrigin(e.Uri)) core.Navigate(e.Uri); else External(e.Uri);
        };
        core.DownloadStarting += (s,e) => {
            e.Handled = true;
            if (!SameOrigin(e.DownloadOperation.Uri)) { e.Cancel = true; return; }
            using (var save = new SaveFileDialog { FileName = Path.GetFileName(e.ResultFilePath), OverwritePrompt = true })
            {
                if (save.ShowDialog(this) == DialogResult.OK) e.ResultFilePath = save.FileName;
                else e.Cancel = true;
            }
        };
        core.NavigationCompleted += (s,e) => {
            if (e.IsSuccess) { status.Visible = false; return; }
            if (e.WebErrorStatus == CoreWebView2WebErrorStatus.OperationCanceled) return;
            status.Visible = true;
            status.Text = "工作台未连接。请从 Pip 菜单重新连接。";
            failed = true;
        };
    }
    bool SameOrigin(string target)
    {
        Uri expected, next;
        return Uri.TryCreate(address, UriKind.Absolute, out expected) &&
            Uri.TryCreate(target, UriKind.Absolute, out next) && next.Scheme == expected.Scheme &&
            String.Equals(next.Authority, expected.Authority, StringComparison.OrdinalIgnoreCase);
    }
    static void External(string target)
    {
        Uri uri;
        if (!Uri.TryCreate(target, UriKind.Absolute, out uri) ||
            (uri.Scheme != Uri.UriSchemeHttp && uri.Scheme != Uri.UriSchemeHttps)) return;
        try { Process.Start(new ProcessStartInfo(uri.AbsoluteUri) { UseShellExecute = true }); }
        catch (System.ComponentModel.Win32Exception) { }
    }

    internal async void UpdateService(string target, string reason)
    {
        if (IsDisposed) return;
        if (target == null)
        {
            if (address != null) generation++;
            failed = false; address = null;
            status.Text = reason ?? "正在连接工作台…";
            status.Visible = true;
            return;
        }
        if (address == target || failed) return;
        address = target;
        int attempt = ++generation;
        try
        {
            if (initialize == null || initialize.IsFaulted) initialize = InitializeBrowser();
            await initialize;
            var value = await session();
            if (IsDisposed || generation != attempt) return;
            if (!Regex.IsMatch(value, @"\A[a-f0-9]{64}\z")) throw new InvalidOperationException("本机会话无效。");
            var cookie = web.CoreWebView2.CookieManager.CreateCookie("codex_lan", value, new Uri(target).Host, "/");
            cookie.IsHttpOnly = true;
            cookie.IsSecure = false;
            cookie.SameSite = CoreWebView2CookieSameSiteKind.Strict;
            web.CoreWebView2.CookieManager.AddOrUpdateCookie(cookie);
            web.CoreWebView2.Navigate(target);
        }
        catch (Exception err)
        {
            if (IsDisposed || generation != attempt) return;
            failed = true;
            status.Visible = true;
            status.Text = "无法打开工作台。请检查 WebView2 Runtime 和连接设置后重新连接。\r\n" + err.Message;
        }
    }
}
