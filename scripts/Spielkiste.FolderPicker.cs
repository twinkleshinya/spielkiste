using System;
using System.Runtime.InteropServices;
namespace Spielkiste {
  [ComImport, Guid("DC1C5A9C-E88A-4DDE-A5A1-60F82A20AEF7")] class FileOpenDialogClass {}
  [ComImport, Guid("43826D1E-E718-42EE-BC55-A1E261C37BFE"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface IShellItem {
    void BindToHandler(IntPtr pbc, ref Guid bhid, ref Guid riid, out IntPtr ppv);
    void GetParent(out IShellItem parent);
    void GetDisplayName(uint sigdn, out IntPtr name);
    void GetAttributes(uint mask, out uint attributes);
    void Compare(IShellItem other, uint hint, out int order);
  }
  [ComImport, Guid("00000114-0000-0000-C000-000000000046"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface IOleWindow {
    void GetWindow(out IntPtr window);
    void ContextSensitiveHelp([MarshalAs(UnmanagedType.Bool)] bool enter);
  }
  [ComVisible(true), Guid("973510DB-7D7F-452B-8975-74A85828D354"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface IFileDialogEvents {
    [PreserveSig] int OnFileOk(IFileOpenDialog dialog);
    [PreserveSig] int OnFolderChanging(IFileOpenDialog dialog, IShellItem folder);
    void OnFolderChange(IFileOpenDialog dialog);
    void OnSelectionChange(IFileOpenDialog dialog);
    void OnShareViolation(IFileOpenDialog dialog, IShellItem item, out uint response);
    void OnTypeChange(IFileOpenDialog dialog);
    void OnOverwrite(IFileOpenDialog dialog, IShellItem item, out uint response);
  }
  [ComVisible(true), ClassInterface(ClassInterfaceType.None)]
  class DialogEvents : IFileDialogEvents {
    public int OnFileOk(IFileOpenDialog dialog) { return 0; }
    public int OnFolderChanging(IFileOpenDialog dialog, IShellItem folder) { return 0; }
    public void OnFolderChange(IFileOpenDialog dialog) {
      FolderPicker.EnsureVisible(dialog);
    }
    public void OnSelectionChange(IFileOpenDialog dialog) {}
    public void OnShareViolation(IFileOpenDialog dialog, IShellItem item, out uint response) { response=0; }
    public void OnTypeChange(IFileOpenDialog dialog) {}
    public void OnOverwrite(IFileOpenDialog dialog, IShellItem item, out uint response) { response=0; }
  }
  [ComImport, Guid("D57C7288-D4AD-4768-BE02-9D969532D960"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface IFileOpenDialog {
    [PreserveSig] int Show(IntPtr owner);
    void SetFileTypes(uint count, IntPtr specs);
    void SetFileTypeIndex(uint index);
    void GetFileTypeIndex(out uint index);
    void Advise(IFileDialogEvents events, out uint cookie);
    void Unadvise(uint cookie);
    void SetOptions(uint options);
    void GetOptions(out uint options);
    void SetDefaultFolder(IShellItem folder);
    void SetFolder(IShellItem folder);
    void GetFolder(out IShellItem folder);
    void GetCurrentSelection(out IShellItem item);
    void SetFileName([MarshalAs(UnmanagedType.LPWStr)] string name);
    void GetFileName([MarshalAs(UnmanagedType.LPWStr)] out string name);
    void SetTitle([MarshalAs(UnmanagedType.LPWStr)] string title);
    void SetOkButtonLabel([MarshalAs(UnmanagedType.LPWStr)] string text);
    void SetFileNameLabel([MarshalAs(UnmanagedType.LPWStr)] string text);
    void GetResult(out IShellItem item);
    void AddPlace(IShellItem item, uint placement);
    void SetDefaultExtension([MarshalAs(UnmanagedType.LPWStr)] string extension);
    void Close(int result);
    void SetClientGuid(ref Guid guid);
    void ClearClientData();
    void SetFilter(IntPtr filter);
    void GetResults(out IntPtr items);
    void GetSelectedItems(out IntPtr items);
  }
  public static class FolderPicker {
    internal static string StagePath;
    static IntPtr OwnerWindow;
    static IntPtr PresentedWindow;
    delegate bool EnumWindowCallback(IntPtr window, IntPtr parameter);
    [DllImport("user32.dll")] static extern bool ShowWindow(IntPtr window, int command);
    [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr window);
    [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] static extern bool IsWindow(IntPtr window);
    [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr window);
    [DllImport("user32.dll")] static extern bool IsIconic(IntPtr window);
    [DllImport("user32.dll")] static extern bool EnumWindows(EnumWindowCallback callback, IntPtr parameter);
    [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern int GetWindowText(IntPtr window, System.Text.StringBuilder title, int count);
    [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr window, out uint process);
    [DllImport("kernel32.dll")] static extern uint GetCurrentThreadId();
    [DllImport("user32.dll")] static extern bool AttachThreadInput(uint from, uint to, bool attach);
    [DllImport("user32.dll")] static extern bool SetWindowPos(IntPtr window, IntPtr after, int x, int y, int width, int height, uint flags);
    static bool IsBrowserWindow(IntPtr window) {
      if(window == IntPtr.Zero || !IsWindow(window) || !IsWindowVisible(window)) return false;
      try {
        uint id;
        GetWindowThreadProcessId(window, out id);
        string name=System.Diagnostics.Process.GetProcessById((int)id).ProcessName.ToLowerInvariant();
        return name=="chrome" || name=="msedge" || name=="firefox" || name=="brave" || name=="opera" || name=="codex" || name=="chatgpt" || name=="spielkiste";
      } catch { return false; }
    }
    static IntPtr FindOwner(string token) {
      if(!System.Text.RegularExpressions.Regex.IsMatch(token ?? "", "^spielkiste-folder-[a-z0-9-]{16,80}$")) return IntPtr.Zero;
      IntPtr selected=IntPtr.Zero;
      EnumWindows(delegate(IntPtr window, IntPtr parameter) {
        if(!IsBrowserWindow(window)) return true;
        var title=new System.Text.StringBuilder(2048);
        GetWindowText(window, title, title.Capacity);
        if(title.ToString().IndexOf("["+token+"]", StringComparison.Ordinal)<0) return true;
        selected=window;
        return false;
      }, IntPtr.Zero);
      if(selected!=IntPtr.Zero) return selected;
      // Embedded browser hosts may keep their own top-level caption instead
      // of the document title. Use only an already foreground browser host;
      // never take ownership from an unrelated application.
      IntPtr foreground=GetForegroundWindow();
      if(!IsBrowserWindow(foreground)) return IntPtr.Zero;
      try {
        uint id;
        GetWindowThreadProcessId(foreground, out id);
        string name=System.Diagnostics.Process.GetProcessById((int)id).ProcessName.ToLowerInvariant();
        return name=="codex" || name=="chatgpt" || name=="spielkiste"?foreground:IntPtr.Zero;
      } catch { return IntPtr.Zero; }
    }
    static bool CanActivate(IntPtr dialog, IntPtr foreground) {
      if(foreground==dialog || (OwnerWindow!=IntPtr.Zero && foreground==OwnerWindow)) return true;
      uint id;
      GetWindowThreadProcessId(foreground, out id);
      return id==(uint)System.Diagnostics.Process.GetCurrentProcess().Id;
    }
    internal static void EnsureVisible(IFileOpenDialog dialog) {
      try {
        IntPtr window;
        ((IOleWindow)dialog).GetWindow(out window);
        if(window != IntPtr.Zero && window!=PresentedWindow) {
          PresentedWindow=window;
          IntPtr foreground=GetForegroundWindow();
          if(CanActivate(window, foreground)) {
            // Restore the shell window itself. The owner is the real browser
            // window, not an invisible form that can become the activation target.
            ShowWindow(window, 1);
            uint id;
            uint foregroundThread=GetWindowThreadProcessId(foreground, out id);
            uint currentThread=GetCurrentThreadId();
            bool attached=foregroundThread!=currentThread && AttachThreadInput(currentThread, foregroundThread, true);
            try {
              SetWindowPos(window, IntPtr.Zero, 0, 0, 0, 0, 0x1|0x2|0x10);
              SetForegroundWindow(window);
            } finally { if(attached) AttachThreadInput(currentThread, foregroundThread, false); }
          } else {
            // If the user has switched applications while the shell loads,
            // retain ownership/z-order without stealing focus back.
            ShowWindow(window, 4); // SW_SHOWNOACTIVATE
          }
          System.IO.File.WriteAllText(StagePath, "Windows dialog visible; owned="+(OwnerWindow!=IntPtr.Zero)+"; foreground="+(GetForegroundWindow()==window));
        }
      } catch { /* The shell may not expose its window until the next event. */ }
    }
    [DllImport("shell32.dll", CharSet=CharSet.Unicode, PreserveSig=false)]
    static extern void SHCreateItemFromParsingName(string name, IntPtr bind, ref Guid iid, out IShellItem item);
    sealed class WindowOwner : System.Windows.Forms.IWin32Window {
      readonly IntPtr handle;
      public WindowOwner(IntPtr window) { handle=window; }
      public IntPtr Handle { get { return handle; } }
    }
    // The fallback uses the same real browser owner as the Common Item Dialog.
    static string ChooseWinForms(string title, string initialPath) {
      System.Windows.Forms.Application.EnableVisualStyles();
      System.Windows.Forms.Application.SetCompatibleTextRenderingDefault(false);
      using (var dialog = new System.Windows.Forms.FolderBrowserDialog()) {
        dialog.Description = title;
        dialog.ShowNewFolderButton = false;
        if (!String.IsNullOrEmpty(initialPath) && System.IO.Directory.Exists(initialPath)) {
          dialog.SelectedPath = initialPath;
        }
        var result=OwnerWindow!=IntPtr.Zero&&IsWindow(OwnerWindow)
          ?dialog.ShowDialog(new WindowOwner(OwnerWindow)):dialog.ShowDialog();
        return result == System.Windows.Forms.DialogResult.OK && !String.IsNullOrEmpty(dialog.SelectedPath)
          ? dialog.SelectedPath : null;
      }
    }
    public static string Choose(string title, string initialPath, string stagePath, string ownerToken) {
      StagePath=stagePath;
      OwnerWindow=FindOwner(ownerToken);
      PresentedWindow=IntPtr.Zero;
      System.IO.File.WriteAllText(stagePath, "creating Windows dialog");
      try {
        // Prefer the Windows Common Item Dialog. It is owned by the current
        // desktop window station and reliably exposes local, mapped and UNC
        // folders when launched from a browser-backed local server.
        var selected = ChooseCom(title, initialPath, stagePath);
        System.IO.File.WriteAllText(stagePath, selected == null ? "cancelled" : "selected folder");
        return selected;
      } catch {
        try {
          System.IO.File.WriteAllText(stagePath, "showing Windows folder dialog");
          var selected = ChooseWinForms(title, initialPath);
          System.IO.File.WriteAllText(stagePath, selected == null ? "cancelled" : "selected folder");
          return selected;
        } catch {
          // Both native dialog implementations failed; let the caller report
          // the concrete error through the result JSON.
        }
      }
      throw new InvalidOperationException("无法打开 Windows 文件夹选择窗口。");
    }
    static string ChooseCom(string title, string initialPath, string stagePath) {
      var dialog = (IFileOpenDialog)new FileOpenDialogClass();
      System.IO.File.WriteAllText(stagePath, "setting Windows dialog options");
      try {
        // FOS_PICKFOLDERS | FORCEFILESYSTEM | NOCHANGEDIR | PATHMUSTEXIST.
        dialog.SetOptions(0x20 | 0x40 | 0x8 | 0x800);
        dialog.SetTitle(title);
        dialog.SetOkButtonLabel("\u9009\u62e9\u6587\u4ef6\u5939");
        IShellItem folder = null;
        try {
          System.IO.File.WriteAllText(stagePath, "resolving initial folder");
          Guid iid = new Guid("43826D1E-E718-42EE-BC55-A1E261C37BFE");
          SHCreateItemFromParsingName(String.IsNullOrEmpty(initialPath) ? "::{20D04FE0-3AEA-1069-A2D8-08002B30309D}" : initialPath, IntPtr.Zero, ref iid, out folder);
          dialog.SetFolder(folder);
        } catch { /* An unavailable initial path must not prevent selection. */ }
        finally { if(folder != null) Marshal.ReleaseComObject(folder); }
        // Keep the native dialog above the exact browser which requested it.
        // Never create a phantom owner or permanently mark the window topmost.
        var events = new DialogEvents();
        uint cookie;
        dialog.Advise(events, out cookie);
        System.IO.File.WriteAllText(stagePath, "showing Windows dialog");
        int result;
        try { result = dialog.Show(OwnerWindow!=IntPtr.Zero&&IsWindow(OwnerWindow)&&!IsIconic(OwnerWindow)?OwnerWindow:IntPtr.Zero); }
        finally { dialog.Unadvise(cookie); GC.KeepAlive(events); }
        if(result == unchecked((int)0x800704C7)) return null;
        Marshal.ThrowExceptionForHR(result);
        IShellItem selected;
        dialog.GetResult(out selected);
        try {
          IntPtr name;
          selected.GetDisplayName(0x80058000, out name); // SIGDN_FILESYSPATH
          try { return Marshal.PtrToStringUni(name); }
          finally { Marshal.FreeCoTaskMem(name); }
        } finally { Marshal.ReleaseComObject(selected); }
      } finally { Marshal.ReleaseComObject(dialog); }
    }
  }
}
public class Program {
 [System.STAThread] public static void Main(string[] args) {
  var json=new System.Web.Script.Serialization.JavaScriptSerializer();
  var req=json.Deserialize<System.Collections.Generic.Dictionary<string,string>>(System.IO.File.ReadAllText(args[0]));
  object result;
  try { string ownerToken;req.TryGetValue("ownerToken",out ownerToken);var chosen=Spielkiste.FolderPicker.Choose(req["description"],req["initialPath"],req["resultPath"]+".stage",ownerToken);result=chosen==null?(object)new {status="cancelled"}:new {status="success",path=chosen}; }
  catch(System.Exception ex){result=new {status="failed",error=ex.Message};}
  System.IO.File.WriteAllText(req["resultPath"],json.Serialize(result));
 }
}
