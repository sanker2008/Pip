using System;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;
using System.Web.Script.Serialization;
using System.Windows.Forms;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;

internal sealed class Workbench : Form
{
    readonly WebView2 web = new WebView2();
    readonly Label status = new Label();
    readonly Func<Task<string>> session;
    readonly Func<string, Task<string>> applyConnection;
    readonly SemaphoreSlim saveDialogs = new SemaphoreSlim(1);
    string address;
    bool failed;
    bool applyingConnection;
    bool choosingCodex;
    string pendingPage = "";
    bool connectionApplied;
    int generation;
    Task initialize;

    internal Workbench(Icon icon, Func<Task<string>> sessionProvider, Func<string, Task<string>> apply)
    {
        session = sessionProvider;
        applyConnection = apply;
        Text = "Pip";
        Icon = icon;
        ClientSize = new Size(1160, 780);
        MinimumSize = new Size(720, 500);
        StartPosition = FormStartPosition.CenterScreen;
        var content = new Panel { Dock = DockStyle.Fill, BackColor = Color.FromArgb(252, 252, 251) };
        web.Dock = DockStyle.Fill;
        status.Dock = DockStyle.Fill;
        status.ForeColor = Color.FromArgb(16, 35, 62);
        status.TextAlign = ContentAlignment.MiddleCenter;
        status.Text = UiLanguage.Text("正在启动工作台…");
        status.Font = new Font("Microsoft YaHei UI", 11);
        content.Controls.Add(web);
        content.Controls.Add(status);
        Controls.Add(content);
        AddWindowControls(content.BackColor);
        Shown += (sender, args) => { if (initialize == null) initialize = InitializeBrowser(); };
    }

    protected override CreateParams CreateParams
    {
        get
        {
            var parameters = base.CreateParams;
            parameters.Style &= ~0x00C00000; // WS_CAPTION; keep the native sizing frame.
            return parameters;
        }
    }

    void AddWindowControls(Color background)
    {
        var bar = new Panel { Width = 120, Height = 26, Anchor = AnchorStyles.Top | AnchorStyles.Right, BackColor = background };
        bar.MouseDown += (sender, e) =>
        {
            if (e.Button != MouseButtons.Left) return;
            ReleaseCapture();
            SendMessage(Handle, 0x00A1, (IntPtr)2, IntPtr.Zero); // WM_NCLBUTTONDOWN, HTCAPTION
        };
        foreach (var glyph in new[] { "×", "□", "−" })
        {
            var button = new Button { Text = glyph, Dock = DockStyle.Right, Width = 40,
                FlatStyle = FlatStyle.Flat, TabStop = true, BackColor = background,
                AccessibleName = glyph == "×" ? UiLanguage.Text("关闭") :
                    glyph == "□" ? UiLanguage.Text("最大化") : UiLanguage.Text("最小化") };
            button.FlatAppearance.BorderSize = 0;
            button.Click += (sender, e) =>
            {
                if (glyph == "×") Close();
                else if (glyph == "−") WindowState = FormWindowState.Minimized;
                else WindowState = WindowState == FormWindowState.Maximized ?
                    FormWindowState.Normal : FormWindowState.Maximized;
            };
            if (glyph == "□") Resize += (sender, e) =>
            {
                button.Text = WindowState == FormWindowState.Maximized ? "❐" : "□";
                button.AccessibleName = UiLanguage.Text(WindowState == FormWindowState.Maximized ? "还原" : "最大化");
            };
            bar.Controls.Add(button);
        }
        status.Controls.Add(bar);
        bar.Location = new Point(status.ClientSize.Width - bar.Width, 0);
        status.MouseDown += (s, e) => { if (e.Button == MouseButtons.Left) DragWindow(); };
    }

    [System.Runtime.InteropServices.DllImport("user32.dll")]
    static extern bool ReleaseCapture();

    [System.Runtime.InteropServices.DllImport("user32.dll")]
    static extern IntPtr SendMessage(IntPtr hwnd, int message, IntPtr wParam, IntPtr lParam);

    void DragWindow()
    {
        ReleaseCapture();
        SendMessage(Handle, 0x00A1, (IntPtr)2, IntPtr.Zero);
    }
    private async Task InitializeBrowser()
    {
        var folder = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "Pip", "WebView2");
        var env = await CoreWebView2Environment.CreateAsync(null, folder);
        await web.EnsureCoreWebView2Async(env);
        var core = web.CoreWebView2;
        core.Settings.IsNonClientRegionSupportEnabled = true;
        core.Settings.AreHostObjectsAllowed = false;
        core.Settings.IsWebMessageEnabled = false;
        string desktopAgent = core.Settings.UserAgent + " PipDesktop/1.0";
        core.Settings.UserAgent = desktopAgent + (UiLanguage.IsEnglish ? " PipLocale/en" : "");
        core.NavigationStarting += (s, e) => {
            if (!SameOrigin(e.Uri)) { e.Cancel = true; if (e.IsUserInitiated) External(e.Uri); return; }
            var path = new Uri(e.Uri).PathAndQuery;
            if (path.StartsWith("/_pip/window/", StringComparison.Ordinal)) {
                e.Cancel = true;
                if (!e.IsUserInitiated || e.IsRedirected || !SameOrigin(core.Source)) return;
                BeginInvoke(new Action(() => {
                    if (path == "/_pip/window/close") Close();
                    if (path == "/_pip/window/minimize") WindowState = FormWindowState.Minimized;
                    if (path == "/_pip/window/maximize") WindowState = WindowState == FormWindowState.Maximized ? FormWindowState.Normal : FormWindowState.Maximized;
                }));
                return;
            }
            if (path != "/_pip/apply-connection" && path != "/_pip/enable-lan" && path != "/_pip/choose-codex") return;
            e.Cancel = true;
            if (!e.IsUserInitiated || e.IsRedirected || !IsConnectionSettings()) return;
            BeginInvoke(new Action(() => {
                if (path == "/_pip/choose-codex") ChooseCodex();
                else ApplyConnection(path == "/_pip/enable-lan" ? "enable-lan" : "apply-web");
            }));
        };
        core.NewWindowRequested += (s, e) => {
            e.Handled = true;
            if (!e.IsUserInitiated) return;
            if (SameOrigin(e.Uri)) core.Navigate(e.Uri); else External(e.Uri);
        };
        core.DownloadStarting += StartDownload;
        core.NavigationCompleted += async (s,e) => {
            if (e.IsSuccess) {
                status.Visible = false;
                if (SameOrigin(core.Source)) {
                    try {
                        using (var reader = new StreamReader(typeof(Workbench).Assembly.GetManifestResourceStream("Pip.WindowControls.js")))
                            await core.ExecuteScriptAsync(reader.ReadToEnd());
                        var preference = await core.ExecuteScriptAsync("localStorage.getItem('pip.language')");
                        if (!IsDisposed && (preference == "\"en\"" || preference == "\"zh-CN\"")) {
                            UiLanguage.Select(preference == "\"en\"");
                            core.Settings.UserAgent = desktopAgent + (UiLanguage.IsEnglish ? " PipLocale/en" : "");
                        }
                    } catch (InvalidOperationException) { /* Window closed during navigation. */ }
                }
                return;
            }
            if (e.WebErrorStatus == CoreWebView2WebErrorStatus.OperationCanceled) return;
            status.Visible = true;
            status.Text = UiLanguage.Text("工作台未连接。请在系统托盘中右键点击 Pip，选择「重新连接工作台」。");
            failed = true;
        };
    }

    async void StartDownload(object sender, CoreWebView2DownloadStartingEventArgs e)
    {
        e.Handled = true;
        if (!SameOrigin(e.DownloadOperation.Uri)) { e.Cancel = true; return; }
        using (e.GetDeferral())
        {
            // Showing a modal dialog after the callback returns avoids WebView2 reentrancy.
            await Task.Yield();
            await saveDialogs.WaitAsync();
            try
            {
                if (IsDisposed) { e.Cancel = true; return; }
                using (var save = new SaveFileDialog { FileName = Path.GetFileName(e.ResultFilePath), OverwritePrompt = true })
                {
                    if (save.ShowDialog(this) != DialogResult.OK) { e.Cancel = true; return; }
                    var target = new DownloadTarget(save.FileName);
                    try
                    {
                        e.ResultFilePath = target.Temporary;
                        TrackDownload(e.DownloadOperation, target);
                    }
                    catch { target.Discard(); throw; }
                }
            }
            catch (Exception error)
            {
                e.Cancel = true;
                MessageBox.Show(this, error.Message, UiLanguage.Text("无法保存下载"));
            }
            finally { saveDialogs.Release(); }
        }
    }

    void TrackDownload(CoreWebView2DownloadOperation download, DownloadTarget target)
    {
        EventHandler<object> changed = null;
        changed = async (sender, args) => {
            var state = download.State;
            if (state == CoreWebView2DownloadState.InProgress) return;
            download.StateChanged -= changed;
            var reason = state == CoreWebView2DownloadState.Interrupted ? download.InterruptReason : CoreWebView2DownloadInterruptReason.None;
            await Task.Yield();
            try
            {
                if (state == CoreWebView2DownloadState.Completed)
                {
                    string alternate = target.Save();
                    if (alternate != null && !IsDisposed) MessageBox.Show(this, UiLanguage.Text("下载已另存为：\r\n") + alternate, UiLanguage.Text("目标文件已变化"));
                }
                else if (reason != CoreWebView2DownloadInterruptReason.UserCanceled && !IsDisposed)
                    MessageBox.Show(this, UiLanguage.Text("下载中断（") + reason + "）。", UiLanguage.Text("下载失败"));
            }
            catch (Exception error)
            {
                if (!IsDisposed) MessageBox.Show(this, error.Message, UiLanguage.Text("保存失败"));
            }
            finally { target.Discard(); }
        };
        download.StateChanged += changed;
    }
    bool SameOrigin(string target)
    {
        Uri expected, next;
        return Uri.TryCreate(address, UriKind.Absolute, out expected) &&
            Uri.TryCreate(target, UriKind.Absolute, out next) && next.Scheme == expected.Scheme &&
            String.Equals(next.Authority, expected.Authority, StringComparison.OrdinalIgnoreCase);
    }

    bool IsConnectionSettings()
    {
        if (IsDisposed || web.CoreWebView2 == null) return false;
        Uri source;
        var url = web.CoreWebView2.Source;
        return SameOrigin(url) && Uri.TryCreate(url, UriKind.Absolute, out source) &&
            source.AbsolutePath == "/" && source.Fragment == "#settings/connection";
    }

    async void ChooseCodex()
    {
        if (choosingCodex || applyingConnection || !IsConnectionSettings()) return;
        choosingCodex = true;
        int attempt = generation;
        try
        {
            using (var dialog = new OpenFileDialog {
                Title = UiLanguage.Text("选择 Codex 可执行文件"), Filter = "Codex (codex.exe)|codex.exe", CheckFileExists = true
            })
            {
                string bin = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "OpenAI", "Codex", "bin");
                if (Directory.Exists(bin)) dialog.InitialDirectory = bin;
                if (dialog.ShowDialog(this) != DialogResult.OK || generation != attempt || !IsConnectionSettings()) return;
                var selected = new JavaScriptSerializer().Serialize(dialog.FileName);
                await web.CoreWebView2.ExecuteScriptAsync("window.dispatchEvent(new CustomEvent('pip:codex-selected',{detail:" + selected + "}))");
            }
        }
        catch (InvalidOperationException) { /* The view was closed while selecting a file. */ }
        finally { choosingCodex = false; }
    }
    static void External(string target)
    {
        Uri uri;
        if (!Uri.TryCreate(target, UriKind.Absolute, out uri) ||
            (uri.Scheme != Uri.UriSchemeHttp && uri.Scheme != Uri.UriSchemeHttps)) return;
        try { Process.Start(new ProcessStartInfo(uri.AbsoluteUri) { UseShellExecute = true }); }
        catch (System.ComponentModel.Win32Exception) { }
    }

    internal void ShowSettings(string section)
    {
        ShowPage("#settings/" + section);
    }

    internal void ShowRuns(string id)
    {
        ShowPage(id == null ? "#runs" : "#runs/" + id);
    }

    private void ShowPage(string page)
    {
        pendingPage = page;
        if (address == null || web.CoreWebView2 == null || status.Visible || applyingConnection) return;
        web.CoreWebView2.Navigate(address + pendingPage);
        pendingPage = "";
    }

    internal void ResetConnection()
    {
        if (applyingConnection) return;
        generation++;
        address = null;
        failed = false;
    }

    async void ApplyConnection(string command)
    {
        if (applyingConnection) return;
        applyingConnection = true;
        string errorMessage = null;
        try
        {
            var target = await applyConnection(command);
            if (IsDisposed) return;
            pendingPage = "#settings/connection";
            connectionApplied = true;
            applyingConnection = false;
            address = null;
            failed = false;
            UpdateService(target, UiLanguage.Text("正在重新连接…"));
        }
        catch (Exception error)
        {
            errorMessage = error.Message;
        }
        finally { applyingConnection = false; }
        if (errorMessage == null || IsDisposed || !SameOrigin(web.CoreWebView2.Source)) return;
        var message = new JavaScriptSerializer().Serialize(errorMessage);
        try { await web.CoreWebView2.ExecuteScriptAsync("window.dispatchEvent(new CustomEvent('pip:connection-error',{detail:" + message + "}))"); }
        catch (InvalidOperationException) { /* The view was closed while applying settings. */ }
    }

    internal async void UpdateService(string target, string reason)
    {
        if (IsDisposed || applyingConnection) return;
        if (target == null)
        {
            if (address != null) generation++;
            failed = false; address = null;
            status.Text = reason ?? UiLanguage.Text("正在连接工作台…");
            status.Visible = true;
            return;
        }
        if (address == target || failed) return;
        address = target;
        int attempt = ++generation;
        try
        {
            if (initialize == null || initialize.IsFaulted) initialize = InitializeBrowser();
            var sessionTask = session();
            await Task.WhenAll(initialize, sessionTask);
            var value = await sessionTask;
            if (IsDisposed || generation != attempt) return;
            if (!Regex.IsMatch(value, @"\A[a-f0-9]{64}\z")) throw new InvalidOperationException(UiLanguage.Text("本机会话无效。"));
            var cookie = web.CoreWebView2.CookieManager.CreateCookie("pip_session", value, new Uri(target).Host, "/");
            cookie.IsHttpOnly = true;
            cookie.IsSecure = false;
            cookie.SameSite = CoreWebView2CookieSameSiteKind.Strict;
            web.CoreWebView2.CookieManager.AddOrUpdateCookie(cookie);
            web.CoreWebView2.Navigate(target + (connectionApplied ? "?connection=applied" : "") + pendingPage);
            pendingPage = "";
            connectionApplied = false;
        }
        catch (Exception err)
        {
            if (IsDisposed || generation != attempt) return;
            failed = true;
            status.Visible = true;
            status.Text = UiLanguage.Text("无法打开工作台。请检查 WebView2 Runtime 和连接设置，再从 Pip 托盘菜单重新连接。\r\n") + err.Message;
        }
    }
}
