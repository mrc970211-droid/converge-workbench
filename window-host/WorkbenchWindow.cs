using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Net;
using System.Runtime.InteropServices;
using System.Text.RegularExpressions;
using System.Web;
using System.Web.Script.Serialization;
using System.Windows.Forms;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;

internal static class Program
{
    [STAThread]
    private static void Main(string[] args)
    {
        AppDomain.CurrentDomain.AssemblyResolve += delegate(object sender, ResolveEventArgs request)
        {
            string name = new System.Reflection.AssemblyName(request.Name).Name;
            if (name != "Microsoft.Web.WebView2.Core" && name != "Microsoft.Web.WebView2.WinForms") return null;
            return System.Reflection.Assembly.LoadFrom(Path.Combine(AppDomain.CurrentDomain.BaseDirectory, name + ".dll"));
        };
        if (args.Length != 2) { Environment.ExitCode = 1; return; }
        Uri origin;
        if (!Uri.TryCreate(args[0], UriKind.Absolute, out origin) || origin.Scheme != "http" ||
            origin.Host != "127.0.0.1" || origin.PathAndQuery != "/" || origin.Port < 24000 || origin.Port >= 38000) { Environment.ExitCode = 1; return; }
        try
        {
            var launch = new JavaScriptSerializer().Deserialize<Dictionary<string, object>>(ReadLaunchFile(args[1]));
            object savedToken;
            if (!launch.TryGetValue("token", out savedToken) || !Regex.IsMatch(Convert.ToString(savedToken), @"\A[a-f0-9]{64}\z")) { Environment.ExitCode = 1; return; }
            string token = Convert.ToString(savedToken);
            try { NativeMethods.SetProcessDpiAwarenessContext(new IntPtr(-4)); }
            catch (EntryPointNotFoundException) { }
            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);
            string profile = Path.Combine(Path.GetDirectoryName(args[1]), "window-profile");
            Application.Run(new WorkbenchSession(origin, token, profile));
        }
        catch (Exception error)
        {
            WriteStartupError(args[1], error);
            Environment.ExitCode = 1;
        }
    }

    internal static string ReadLaunchFile(string file)
    {
        using (var stream = new FileStream(file, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete))
        using (var reader = new StreamReader(stream)) return reader.ReadToEnd();
    }

    internal static void WriteStartupError(string launchFile, Exception error)
    {
        try
        {
            string directory = Path.GetDirectoryName(launchFile);
            File.WriteAllText(Path.Combine(directory, "window-host.log"),
                DateTime.UtcNow.ToString("o") + " " + error.GetType().Name + " 0x" + error.HResult.ToString("X8") + Environment.NewLine);
        }
        catch (IOException) { }
        catch (UnauthorizedAccessException) { }
    }
}

internal sealed class WorkbenchSession : ApplicationContext
{
    private readonly Uri origin;
    private string token;
    private readonly string profile;
    private System.Threading.Tasks.Task<CoreWebView2Environment> environment;
    private int windows;
    private readonly List<WorkbenchWindow> openWindows = new List<WorkbenchWindow>();
    private readonly string preferencesFile;
    private readonly string launchFile;
    private readonly System.Windows.Forms.Timer recoveryTimer;
    private bool checkingConnection;
    internal int ZoomPercent { get; private set; }

    internal WorkbenchSession(Uri origin, string token, string profile)
    {
        this.origin = origin;
        this.token = token;
        this.profile = profile;
        preferencesFile = Path.Combine(Path.GetDirectoryName(profile), "window-preferences.json");
        launchFile = Path.Combine(Path.GetDirectoryName(profile), "workbench-runtime.json");
        ZoomPercent = 100;
        try
        {
            var saved = new JavaScriptSerializer().Deserialize<Dictionary<string, int>>(File.ReadAllText(preferencesFile));
            int zoom;
            if (saved.TryGetValue("zoomPercent", out zoom) && zoom >= 50 && zoom <= 200 && zoom % 10 == 0) ZoomPercent = zoom;
        }
        catch (IOException) { }
        catch (UnauthorizedAccessException) { }
        catch (ArgumentException) { }
        catch (InvalidOperationException) { }
        Open(new Uri(origin, "#" + token), false);
        recoveryTimer = new System.Windows.Forms.Timer { Interval = 3000 };
        recoveryTimer.Tick += async delegate
        {
            if (checkingConnection || openWindows.Count == 0) return;
            checkingConnection = true;
            try
            {
                string nextToken = token;
                try
                {
                    var saved = new JavaScriptSerializer().Deserialize<Dictionary<string, object>>(Program.ReadLaunchFile(launchFile));
                    object value;
                    if (saved.TryGetValue("token", out value) && Regex.IsMatch(Convert.ToString(value), @"\A[a-f0-9]{64}\z")) nextToken = Convert.ToString(value);
                }
                catch (IOException) { }
                catch (ArgumentException) { }
                catch (InvalidOperationException) { }
                bool healthy = await Probe(nextToken);
                bool changed = token != nextToken;
                if (healthy) token = nextToken;
                foreach (WorkbenchWindow window in openWindows.ToArray()) window.ConnectionState(healthy, token, changed);
            }
            catch (Exception error) { WindowStartupFailed(error); }
            finally { checkingConnection = false; }
        };
        recoveryTimer.Start();
    }

    private async System.Threading.Tasks.Task<bool> Probe(string key)
    {
        HttpWebRequest request = (HttpWebRequest)WebRequest.Create(new Uri(origin, "/runtime-ready"));
        request.Proxy = null;
        request.Headers["Authorization"] = "Bearer " + key;
        request.Timeout = 2500;
        try
        {
            var pending = request.GetResponseAsync();
            if (await System.Threading.Tasks.Task.WhenAny(pending, System.Threading.Tasks.Task.Delay(2500)) != pending) request.Abort();
            using (var response = (HttpWebResponse)await pending) return response.StatusCode == HttpStatusCode.OK;
        }
        catch (WebException) { return false; }
        catch (IOException) { return false; }
    }

    internal void ReplaceFailedWindow(WorkbenchWindow window, Uri current)
    {
        environment = null;
        Open(new UriBuilder(current) { Fragment = token }.Uri, window.IsPopout);
        window.Close();
    }

    protected override void ExitThreadCore()
    {
        if (recoveryTimer != null) recoveryTimer.Dispose();
        base.ExitThreadCore();
    }

    internal void SetZoom(int percent)
    {
        if (percent < 50 || percent > 200 || percent % 10 != 0) return;
        ZoomPercent = percent;
        try { File.WriteAllText(preferencesFile, "{\"zoomPercent\":" + percent + "}"); }
        catch (IOException) { }
        catch (UnauthorizedAccessException) { }
        foreach (WorkbenchWindow window in openWindows) window.ApplyZoom();
    }

    internal void WindowStartupFailed(Exception error)
    {
        Program.WriteStartupError(Path.Combine(Path.GetDirectoryName(profile), "workbench-runtime.json"), error);
    }

    internal System.Threading.Tasks.Task<CoreWebView2Environment> BrowserEnvironment()
    {
        if (environment == null) environment = CoreWebView2Environment.CreateAsync(null, profile);
        return environment;
    }

    internal bool IsLocal(Uri url)
    {
        return url != null && url.Scheme == origin.Scheme && url.Host == origin.Host && url.Port == origin.Port;
    }

    internal bool OpenChat(Uri url)
    {
        if (!IsLocal(url) || url.AbsolutePath != "/" || url.Fragment != "#" + token ||
            HttpUtility.ParseQueryString(url.Query)["view"] != "chat") return false;
        Open(url, true);
        return true;
    }

    private void Open(Uri url, bool popout)
    {
        var window = new WorkbenchWindow(this, url, popout);
        openWindows.Add(window);
        windows++;
        window.FormClosed += delegate
        {
            openWindows.Remove(window);
            if (--windows == 0) ExitThread();
        };
        window.Show();
    }
}

internal sealed class WorkbenchWindow : Form
{
    private readonly WorkbenchSession session;
    private readonly WebView2 browser;
    private readonly Uri startUrl;
    private readonly bool popout;
    private bool? lastMaximized;
    private bool navigationFailed, browserFailed;
    private Panel recoveryPanel;
    internal bool IsPopout { get { return popout; } }

    internal WorkbenchWindow(WorkbenchSession session, Uri startUrl, bool popout)
    {
        this.session = session;
        this.startUrl = startUrl;
        this.popout = popout;
        Text = "Agent 群组工作台";
        StartPosition = FormStartPosition.CenterScreen;
        FormBorderStyle = FormBorderStyle.None;
        AutoScaleMode = AutoScaleMode.Dpi;
        BackColor = Color.FromArgb(17, 23, 35);
        Size = popout ? new Size(760, 800) : new Size(1200, 800);
        MinimumSize = popout ? new Size(360, 300) : new Size(600, 400);
        string iconFile = Path.GetFullPath(Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "..", "app-icon.ico"));
        if (File.Exists(iconFile)) Icon = new Icon(iconFile);
        browser = new WebView2 { DefaultBackgroundColor = BackColor, AllowExternalDrop = true, Dock = DockStyle.Fill };
        Controls.Add(browser);
        UpdateResizeBorder();
    }

    protected override CreateParams CreateParams
    {
        get
        {
            CreateParams parameters = base.CreateParams;
            parameters.Style |= 0x00040000 | 0x00080000 | 0x00020000 | 0x00010000;
            return parameters;
        }
    }

    protected override async void OnShown(EventArgs args)
    {
        base.OnShown(args);
        try
        {
            await browser.EnsureCoreWebView2Async(await session.BrowserEnvironment());
            if (IsDisposed) return;
            CoreWebView2 web = browser.CoreWebView2;
            web.Settings.IsZoomControlEnabled = false;
            ApplyZoom();
            web.Settings.AreDefaultScriptDialogsEnabled = true;
            await web.AddScriptToExecuteOnDocumentCreatedAsync("window.workbenchDesktop = true;");
            web.WebMessageReceived += ReceiveMessage;
            web.NavigationStarting += delegate(object sender, CoreWebView2NavigationStartingEventArgs navigation)
            {
                Uri url;
                if (!Uri.TryCreate(navigation.Uri, UriKind.Absolute, out url) || !session.IsLocal(url))
                {
                    navigation.Cancel = true;
                    OpenExternal(url);
                }
            };
            web.NewWindowRequested += delegate(object sender, CoreWebView2NewWindowRequestedEventArgs popup)
            {
                popup.Handled = true;
                Uri url;
                if (!Uri.TryCreate(popup.Uri, UriKind.Absolute, out url)) return;
                if (!session.OpenChat(url) && !session.IsLocal(url)) OpenExternal(url);
            };
            web.DocumentTitleChanged += delegate { Text = web.DocumentTitle; };
            web.NavigationCompleted += delegate(object sender, CoreWebView2NavigationCompletedEventArgs navigation)
            {
                navigationFailed = !navigation.IsSuccess;
                if (navigationFailed) ShowRecovery();
                else if (recoveryPanel != null) recoveryPanel.Visible = false;
            };
            web.ProcessFailed += delegate(object sender, CoreWebView2ProcessFailedEventArgs failure)
            {
                browserFailed = failure.ProcessFailedKind == CoreWebView2ProcessFailedKind.BrowserProcessExited;
                navigationFailed = true;
                ShowRecovery();
            };
            web.Navigate(startUrl.AbsoluteUri);
        }
        catch (Exception error)
        {
            session.WindowStartupFailed(error);
            if (!popout) Environment.ExitCode = 1;
            Close();
        }
    }

    private void ShowRecovery()
    {
        if (IsDisposed) return;
        if (recoveryPanel == null)
        {
            recoveryPanel = new Panel { Dock = DockStyle.Fill, BackColor = Color.FromArgb(17, 23, 35) };
            var label = new Label { Dock = DockStyle.Fill, TextAlign = ContentAlignment.MiddleCenter, ForeColor = Color.White,
                Font = new Font("Microsoft YaHei UI", 14), Text = "工作台正在恢复连接…\r\n后台恢复后会自动返回，任务断点保留。" };
            recoveryPanel.Controls.Add(label); Controls.Add(recoveryPanel);
        }
        recoveryPanel.Visible = true; recoveryPanel.BringToFront();
    }

    internal void ConnectionState(bool healthy, string key, bool changed)
    {
        if (IsDisposed || browser.CoreWebView2 == null) return;
        if (!healthy) { ShowRecovery(); return; }
        Uri current = browser.Source != null && session.IsLocal(browser.Source) ? browser.Source : startUrl;
        if (browserFailed) { session.ReplaceFailedWindow(this, current); return; }
        if (navigationFailed || changed)
        {
            navigationFailed = false;
            browser.CoreWebView2.Navigate(new UriBuilder(current) { Fragment = key }.Uri.AbsoluteUri);
        }
        else if (recoveryPanel != null) recoveryPanel.Visible = false;
    }

    private static void OpenExternal(Uri url)
    {
        if (url == null || (url.Scheme != "http" && url.Scheme != "https")) return;
        try { Process.Start(new ProcessStartInfo(url.AbsoluteUri) { UseShellExecute = true }); }
        catch (System.ComponentModel.Win32Exception) { }
    }

    private void ReceiveMessage(object sender, CoreWebView2WebMessageReceivedEventArgs message)
    {
        Uri url;
        if (!Uri.TryCreate(message.Source, UriKind.Absolute, out url) || !session.IsLocal(url) || url.AbsolutePath != "/") return;
        string command;
        try { command = message.TryGetWebMessageAsString(); }
        catch (ArgumentException) { return; }
        if (command == "window:zoom:get") { ApplyZoom(); return; }
        if (command.StartsWith("window:zoom:", StringComparison.Ordinal))
        {
            int percent;
            if (int.TryParse(command.Substring(12), out percent)) session.SetZoom(percent);
            return;
        }
        if (Regex.IsMatch(command, @"\Awindow:background:#[0-9a-fA-F]{6}\z"))
        {
            BackColor = ColorTranslator.FromHtml(command.Substring(18));
            browser.DefaultBackgroundColor = BackColor;
            Invalidate();
            return;
        }
        switch (command)
        {
            case "window:ready": UpdateWindowState(true); break;
            case "window:drag":
                if (NativeMethods.GetAsyncKeyState(1) < 0)
                {
                    NativeMethods.ReleaseCapture();
                    NativeMethods.SendMessage(Handle, 0x00A1, new IntPtr(2), IntPtr.Zero);
                }
                break;
            case "window:minimize": WindowState = FormWindowState.Minimized; break;
            case "window:toggle-maximize":
                WindowState = WindowState == FormWindowState.Maximized ? FormWindowState.Normal : FormWindowState.Maximized;
                break;
            case "window:close": Close(); break;
        }
    }

    internal void ApplyZoom()
    {
        if (browser == null || browser.CoreWebView2 == null || IsDisposed) return;
        browser.ZoomFactor = session.ZoomPercent / 100.0;
        browser.CoreWebView2.PostWebMessageAsString("window:zoom:" + session.ZoomPercent);
    }

    private void UpdateWindowState(bool force)
    {
        if (browser == null || browser.CoreWebView2 == null || WindowState == FormWindowState.Minimized) return;
        bool maximized = WindowState == FormWindowState.Maximized;
        if (!force && lastMaximized == maximized) return;
        lastMaximized = maximized;
        browser.CoreWebView2.PostWebMessageAsString(maximized ? "window:maximized" : "window:restored");
    }

    protected override void OnHandleCreated(EventArgs args)
    {
        base.OnHandleCreated(args);
        int borderNone = unchecked((int)0xFFFFFFFE);
        NativeMethods.DwmSetWindowAttribute(Handle, 34, ref borderNone, sizeof(int));
        UpdateResizeBorder();
    }

    private int ResizeMargin()
    {
        uint dpi = 96;
        if (IsHandleCreated)
        {
            try { dpi = NativeMethods.GetDpiForWindow(Handle); }
            catch (EntryPointNotFoundException) { }
        }
        return Math.Max(6, (int)(dpi * 7 / 96));
    }

    private void UpdateResizeBorder()
    {
        var border = new Padding(WindowState == FormWindowState.Normal ? ResizeMargin() : 0);
        if (Padding != border) Padding = border;
    }

    protected override void OnResize(EventArgs args)
    {
        base.OnResize(args);
        UpdateResizeBorder();
        UpdateWindowState(false);
    }

    protected override void WndProc(ref Message message)
    {
        // WS_THICKFRAME is needed for native resize/snap, but its legacy
        // non-client painting can flash a white frame around our WebView.
        if (message.Msg == 0x0085) { message.Result = IntPtr.Zero; return; } // WM_NCPAINT
        if (message.Msg == 0x0086) // WM_NCACTIVATE: update activation without repainting the frame
        {
            message.Result = NativeMethods.DefWindowProc(message.HWnd, message.Msg, message.WParam, new IntPtr(-1));
            return;
        }
        const int calculateClient = 0x0083;
        const int hitTest = 0x0084;
        if (message.Msg == calculateClient)
        {
            if (message.WParam != IntPtr.Zero && NativeMethods.IsZoomed(message.HWnd))
            {
                Rectangle area = Screen.FromHandle(message.HWnd).WorkingArea;
                Marshal.StructureToPtr(new NativeMethods.Rect(area), message.LParam, false);
            }
            message.Result = IntPtr.Zero;
            return;
        }
        base.WndProc(ref message);
        if (message.Msg == 0x02E0) UpdateResizeBorder(); // WM_DPICHANGED
        if (message.Msg != hitTest || message.Result.ToInt32() != 1 || WindowState != FormWindowState.Normal) return;
        long packed = message.LParam.ToInt64();
        Point position = PointToClient(new Point((short)packed, (short)(packed >> 16)));
        int margin = ResizeMargin();
        int corner = margin * 2;
        bool left = position.X < margin, right = position.X >= ClientSize.Width - margin;
        bool top = position.Y < margin, bottom = position.Y >= ClientSize.Height - margin;
        bool nearLeft = position.X < corner, nearRight = position.X >= ClientSize.Width - corner;
        bool nearTop = position.Y < corner, nearBottom = position.Y >= ClientSize.Height - corner;
        if (top || bottom)
            message.Result = (IntPtr)(top ? (nearLeft ? 13 : nearRight ? 14 : 12) : (nearLeft ? 16 : nearRight ? 17 : 15));
        else if (left || right)
            message.Result = (IntPtr)(left ? (nearTop ? 13 : nearBottom ? 16 : 10) : (nearTop ? 14 : nearBottom ? 17 : 11));
    }
}

internal static class NativeMethods
{
    [StructLayout(LayoutKind.Sequential)]
    internal struct Rect
    {
        public int Left, Top, Right, Bottom;
        internal Rect(Rectangle area) { Left = area.Left; Top = area.Top; Right = area.Right; Bottom = area.Bottom; }
    }

    [DllImport("user32")] internal static extern bool SetProcessDpiAwarenessContext(IntPtr context);
    [DllImport("user32")] internal static extern bool IsZoomed(IntPtr handle);
    [DllImport("user32")] internal static extern uint GetDpiForWindow(IntPtr handle);
    [DllImport("user32")] internal static extern short GetAsyncKeyState(int key);
    [DllImport("user32")] internal static extern bool ReleaseCapture();
    [DllImport("user32")] internal static extern IntPtr SendMessage(IntPtr handle, int message, IntPtr wParam, IntPtr lParam);
    [DllImport("user32", CharSet = CharSet.Auto)] internal static extern IntPtr DefWindowProc(IntPtr handle, int message, IntPtr wParam, IntPtr lParam);
    [DllImport("dwmapi")] internal static extern int DwmSetWindowAttribute(IntPtr handle, int attribute, ref int value, int size);
}
