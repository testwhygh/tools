using System;
using System.Collections.Concurrent;
using System.Collections.Generic;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Web.Script.Serialization;

namespace RememberUploadFolderHost
{
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    internal struct FilterSpec
    {
        public string Label;
        public string Pattern;
    }

    [ComImport]
    [Guid("43826D1E-E718-42EE-BC55-A1E261C37BFE")]
    [InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    internal interface IShellNode
    {
        void Slot0();
        void Slot1();
        void GetName(uint kind, [MarshalAs(UnmanagedType.LPWStr)] out string text);
        void Slot3();
        void Slot4();
    }

    [ComImport]
    [Guid("B63EA76D-1F85-456F-A19C-48159EFA858B")]
    [InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    internal interface IShellNodeList
    {
        void Slot0();
        void Slot1();
        void Slot2();
        void Slot3();
        void Count(out uint total);
        void At(uint index, out IShellNode item);
    }

    [ComImport]
    [Guid("d57c7288-d4ad-4768-be02-9d969532d960")]
    [InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    internal interface INativeOpenDialog
    {
        [PreserveSig]
        int Display(IntPtr ownerHwnd);
        void ApplyFilters(uint count, [MarshalAs(UnmanagedType.LPArray, SizeParamIndex = 0)] FilterSpec[] specs);
        void ApplyFilterIndex(uint idx);
        void Slot3();
        void Slot4();
        void Slot5();
        void ApplyFlags(uint flags);
        void ReadFlags(out uint flags);
        void ApplyDefaultDir(IShellNode dir);
        void ApplyDir(IShellNode dir);
        void Slot10();
        void Slot11();
        void ApplyFileName([MarshalAs(UnmanagedType.LPWStr)] string name);
        void Slot13();
        void ApplyTitle([MarshalAs(UnmanagedType.LPWStr)] string title);
        void Slot15();
        void Slot16();
        void Slot17();
        void Slot18();
        void Slot19();
        void Slot20();
        void Slot21();
        void Slot22();
        void Slot23();
        void SelectedItems(out IShellNodeList list);
    }

    [ComImport]
    [Guid("DC1C5A9C-E88A-4dde-A5A1-60F82A20AEF7")]
    internal class NativeOpenDialogCoClass { }

    internal sealed class PickRequest
    {
        public string RequestId;
        public string MatchKey;
        public bool Multiple;
        public string AcceptAttr;
    }

    internal static class Program
    {
        private const string HOST_VERSION = "2.3.0";
        private const int CHUNK_SIZE = 512 * 1024;

        private const uint FLAG_ALLOWMULTISELECT = 0x00000200;
        private const uint FLAG_FORCEFILESYSTEM = 0x00000040;
        private const uint FLAG_PATHMUSTEXIST = 0x00000800;
        private const uint FLAG_FILEMUSTEXIST = 0x00001000;
        private const uint FLAG_DONTADDTORECENT = 0x02000000;
        private const uint NAME_FILESYSPATH = 0x80058000;

        private static readonly IntPtr PM_V2_CONTEXT = new IntPtr(-4);
        private static readonly Guid ShellNodeIid = new Guid("43826D1E-E718-42EE-BC55-A1E261C37BFE");

        [DllImport("user32.dll", SetLastError = true)]
        private static extern bool SetProcessDpiAwarenessContext(IntPtr ctx);

        [DllImport("shcore.dll")]
        private static extern int SetProcessDpiAwareness(int level);

        [DllImport("user32.dll")]
        private static extern bool SetProcessDPIAware();

        [DllImport("user32.dll")]
        private static extern IntPtr GetForegroundWindow();

        [DllImport("shell32.dll", CharSet = CharSet.Unicode)]
        private static extern int SHCreateItemFromParsingName(string path, IntPtr ctx, ref Guid iid, out IShellNode node);

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode)]
        private static extern IntPtr LoadLibrary(string name);

        private static readonly string DataDir = Path.Combine(
            Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
            "RememberUploadFolder"
        );
        private static readonly string StorePath = Path.Combine(DataDir, "folders.json");
        private static readonly string SettingsPath = Path.Combine(DataDir, "settings.json");

        private static readonly object StdoutLock = new object();
        private static readonly object StoreLock = new object();
        private static Dictionary<string, string> _foldersCache;
        private static DateTime _storeLastWriteUtc = DateTime.MinValue;

        private static Stream _stdin;
        private static Stream _stdout;

        private static readonly BlockingCollection<object> StaWorkQueue = new BlockingCollection<object>();
        private static INativeOpenDialog _readyDialog;
        private static readonly Dictionary<string, IShellNode> _shellCache = new Dictionary<string, IShellNode>(StringComparer.OrdinalIgnoreCase);

        [ThreadStatic]
        private static JavaScriptSerializer _serializer;

        private static JavaScriptSerializer Json
        {
            get
            {
                if (_serializer == null)
                {
                    _serializer = new JavaScriptSerializer { MaxJsonLength = 16 * 1024 * 1024 };
                }
                return _serializer;
            }
        }

        private static void EnableDpiAwareness()
        {
            try
            {
                if (SetProcessDpiAwarenessContext(PM_V2_CONTEXT)) return;
            }
            catch { }

            try
            {
                if (SetProcessDpiAwareness(2) == 0) return;
            }
            catch { }

            try { SetProcessDPIAware(); } catch { }
        }

        private static void Main()
        {
            EnableDpiAwareness();

            _stdin = Console.OpenStandardInput();
            _stdout = Console.OpenStandardOutput();

            LoadFolders();

            var staThread = new Thread(StaWorkerLoop)
            {
                IsBackground = true,
                Name = "NativeDialogSTA"
            };
            staThread.SetApartmentState(ApartmentState.STA);
            staThread.Start();

            while (true)
            {
                string raw = ReadMessage();
                if (raw == null) break;

                try
                {
                    var req = Json.Deserialize<Dictionary<string, object>>(raw);
                    if (req == null) continue;
                    HandleRequest(req);
                }
                catch (Exception ex)
                {
                    WriteMessage(new Dictionary<string, object>
                    {
                        { "type", "error" },
                        { "error", ex.Message }
                    });
                }
            }

            StaWorkQueue.CompleteAdding();
        }

        private static INativeOpenDialog TakeOrCreateDialog()
        {
            if (_readyDialog != null)
            {
                var dlg = _readyDialog;
                _readyDialog = null;
                return dlg;
            }
            return (INativeOpenDialog)new NativeOpenDialogCoClass();
        }

        private static void PrepareNextDialog()
        {
            if (_readyDialog != null) return;
            try
            {
                _readyDialog = (INativeOpenDialog)new NativeOpenDialogCoClass();
            }
            catch
            {
                _readyDialog = null;
            }
        }

        private static IShellNode ResolveShellNode(string folderPath)
        {
            if (string.IsNullOrEmpty(folderPath)) return null;

            IShellNode cached;
            if (_shellCache.TryGetValue(folderPath, out cached))
            {
                if (Directory.Exists(folderPath)) return cached;
                _shellCache.Remove(folderPath);
                try { Marshal.ReleaseComObject(cached); } catch { }
                return null;
            }

            if (!Directory.Exists(folderPath)) return null;

            Guid iid = ShellNodeIid;
            IShellNode node;
            if (SHCreateItemFromParsingName(folderPath, IntPtr.Zero, ref iid, out node) == 0 && node != null)
            {
                if (_shellCache.Count >= 32)
                {
                    foreach (var kv in _shellCache)
                    {
                        try { Marshal.ReleaseComObject(kv.Value); } catch { }
                    }
                    _shellCache.Clear();
                }
                _shellCache[folderPath] = node;
                return node;
            }
            return null;
        }

        private static void StaWorkerLoop()
        {
            // Pre-load common file dialog DLLs and pre-instantiate the first COM dialog while idle
            try
            {
                LoadLibrary("comdlg32.dll");
                LoadLibrary("explorerframe.dll");
            }
            catch { }

            PrepareNextDialog();

            foreach (var item in StaWorkQueue.GetConsumingEnumerable())
            {
                string prewarmFolder = item as string;
                if (prewarmFolder != null)
                {
                    PrepareNextDialog();
                    ResolveShellNode(prewarmFolder);
                    continue;
                }

                var pick = item as PickRequest;
                if (pick != null)
                {
                    try
                    {
                        ExecutePick(pick);
                    }
                    catch (Exception ex)
                    {
                        WriteMessage(new Dictionary<string, object>
                        {
                            { "type", "error" },
                            { "requestId", pick.RequestId },
                            { "error", ex.Message }
                        });
                    }
                    finally
                    {
                        PrepareNextDialog();
                    }
                }
            }
        }

        private static void HandleRequest(Dictionary<string, object> req)
        {
            string action = GetString(req, "action");
            string requestId = GetString(req, "requestId");

            switch (action)
            {
                case "ping":
                    WriteMessage(new Dictionary<string, object>
                    {
                        { "type", "pong" },
                        { "requestId", requestId },
                        { "ok", true },
                        { "version", HOST_VERSION },
                        { "storePath", StorePath }
                    });
                    break;

                case "prewarm":
                {
                    string matchKey = GetString(req, "matchKey");
                    string saved = string.IsNullOrEmpty(matchKey) ? "" : GetFolder(matchKey);
                    if (!string.IsNullOrEmpty(saved))
                    {
                        StaWorkQueue.Add(saved);
                    }
                    if (!string.IsNullOrEmpty(requestId))
                    {
                        WriteMessage(new Dictionary<string, object>
                        {
                            { "type", "prewarmed" },
                            { "requestId", requestId },
                            { "ok", true }
                        });
                    }
                    break;
                }

                case "get_folder":
                {
                    string matchKey = GetString(req, "matchKey");
                    WriteMessage(new Dictionary<string, object>
                    {
                        { "type", "folder" },
                        { "requestId", requestId },
                        { "ok", true },
                        { "matchKey", matchKey },
                        { "folder", GetFolder(matchKey) }
                    });
                    break;
                }

                case "list_folders":
                    WriteMessage(new Dictionary<string, object>
                    {
                        { "type", "folders" },
                        { "requestId", requestId },
                        { "ok", true },
                        { "folders", SnapshotFolders() }
                    });
                    break;

                case "delete_folder":
                    DeleteFolder(GetString(req, "matchKey"));
                    WriteMessage(new Dictionary<string, object>
                    {
                        { "type", "deleted" },
                        { "requestId", requestId },
                        { "ok", true }
                    });
                    break;

                case "clear_all":
                    ClearAllFolders();
                    WriteMessage(new Dictionary<string, object>
                    {
                        { "type", "cleared" },
                        { "requestId", requestId },
                        { "ok", true }
                    });
                    break;

                case "get_settings":
                    WriteMessage(new Dictionary<string, object>
                    {
                        { "type", "settings" },
                        { "requestId", requestId },
                        { "ok", true },
                        { "settings", LoadSettings() }
                    });
                    break;

                case "save_settings":
                {
                    object sObj;
                    if (req.TryGetValue("settings", out sObj) && sObj is Dictionary<string, object>)
                    {
                        SaveSettings((Dictionary<string, object>)sObj);
                    }
                    WriteMessage(new Dictionary<string, object>
                    {
                        { "type", "settings_saved" },
                        { "requestId", requestId },
                        { "ok", true }
                    });
                    break;
                }

                case "pick":
                    StaWorkQueue.Add(new PickRequest
                    {
                        RequestId = requestId,
                        MatchKey = GetString(req, "matchKey"),
                        Multiple = GetBool(req, "multiple"),
                        AcceptAttr = GetString(req, "accept")
                    });
                    break;

                default:
                    WriteMessage(new Dictionary<string, object>
                    {
                        { "type", "error" },
                        { "requestId", requestId },
                        { "error", "Unknown action: " + action }
                    });
                    break;
            }
        }

        private static void ExecutePick(PickRequest pick)
        {
            string savedDir = string.IsNullOrEmpty(pick.MatchKey) ? "" : GetFolder(pick.MatchKey);
            IShellNode folderNode = ResolveShellNode(savedDir);

            List<string> selectedPaths = null;
            INativeOpenDialog dlg = TakeOrCreateDialog();

            try
            {
                uint opts;
                dlg.ReadFlags(out opts);
                opts |= FLAG_FORCEFILESYSTEM | FLAG_PATHMUSTEXIST | FLAG_FILEMUSTEXIST | FLAG_DONTADDTORECENT;
                if (pick.Multiple)
                {
                    opts |= FLAG_ALLOWMULTISELECT;
                }
                dlg.ApplyFlags(opts);

                dlg.ApplyTitle(pick.Multiple ? "选择文件（可多选）" : "选择文件");

                FilterSpec[] filters = BuildFilterSpecs(pick.AcceptAttr);
                dlg.ApplyFilters((uint)filters.Length, filters);
                dlg.ApplyFilterIndex(1);

                if (folderNode != null)
                {
                    dlg.ApplyDir(folderNode);
                }

                IntPtr fgHwnd = GetForegroundWindow();
                int hr = dlg.Display(fgHwnd);

                if (hr == 0)
                {
                    IShellNodeList list;
                    dlg.SelectedItems(out list);
                    if (list != null)
                    {
                        try
                        {
                            uint count;
                            list.Count(out count);
                            selectedPaths = new List<string>((int)count);
                            for (uint i = 0; i < count; i++)
                            {
                                IShellNode node;
                                list.At(i, out node);
                                if (node != null)
                                {
                                    try
                                    {
                                        string path;
                                        node.GetName(NAME_FILESYSPATH, out path);
                                        if (!string.IsNullOrEmpty(path))
                                        {
                                            selectedPaths.Add(path);
                                        }
                                    }
                                    finally
                                    {
                                        Marshal.ReleaseComObject(node);
                                    }
                                }
                            }
                        }
                        finally
                        {
                            Marshal.ReleaseComObject(list);
                        }
                    }
                }
            }
            finally
            {
                try { Marshal.ReleaseComObject(dlg); } catch { }
            }

            if (selectedPaths == null || selectedPaths.Count == 0)
            {
                WriteMessage(new Dictionary<string, object>
                {
                    { "type", "cancelled" },
                    { "requestId", pick.RequestId }
                });
                return;
            }

            string chosenFolder = Path.GetDirectoryName(selectedPaths[0]) ?? "";
            if (!string.IsNullOrEmpty(pick.MatchKey) && !string.IsNullOrEmpty(chosenFolder))
            {
                SetFolder(pick.MatchKey, chosenFolder);
                ResolveShellNode(chosenFolder);
            }

            byte[] buffer = new byte[CHUNK_SIZE];
            for (int i = 0; i < selectedPaths.Count; i++)
            {
                string filePath = selectedPaths[i];
                var fi = new FileInfo(filePath);
                long lastModMs = (long)(fi.LastWriteTimeUtc - new DateTime(1970, 1, 1, 0, 0, 0, DateTimeKind.Utc)).TotalMilliseconds;

                WriteMessage(new Dictionary<string, object>
                {
                    { "type", "file_start" },
                    { "requestId", pick.RequestId },
                    { "fileIndex", i },
                    { "name", fi.Name },
                    { "mimeType", GuessMimeType(fi.Extension) },
                    { "lastModified", lastModMs }
                });

                using (var fs = new FileStream(filePath, FileMode.Open, FileAccess.Read, FileShare.ReadWrite))
                {
                    if (fs.Length == 0)
                    {
                        WriteMessage(new Dictionary<string, object>
                        {
                            { "type", "file_chunk" },
                            { "requestId", pick.RequestId },
                            { "fileIndex", i },
                            { "chunkBase64", "" }
                        });
                    }
                    else
                    {
                        int read;
                        while ((read = fs.Read(buffer, 0, buffer.Length)) > 0)
                        {
                            WriteMessage(new Dictionary<string, object>
                            {
                                { "type", "file_chunk" },
                                { "requestId", pick.RequestId },
                                { "fileIndex", i },
                                { "chunkBase64", Convert.ToBase64String(buffer, 0, read) }
                            });
                        }
                    }
                }
            }

            WriteMessage(new Dictionary<string, object>
            {
                { "type", "complete" },
                { "requestId", pick.RequestId },
                { "folder", chosenFolder }
            });
        }

        private static FilterSpec[] BuildFilterSpecs(string acceptAttr)
        {
            var allSpec = new FilterSpec { Label = "所有文件 (*.*)", Pattern = "*.*" };
            if (string.IsNullOrWhiteSpace(acceptAttr))
            {
                return new[] { allSpec };
            }

            var exts = new List<string>();
            foreach (string raw in acceptAttr.Split(','))
            {
                string t = raw.Trim().ToLowerInvariant();
                if (string.IsNullOrEmpty(t) || t == "*/*") continue;

                if (t == "image/*")
                    exts.AddRange(new[] { "*.png", "*.jpg", "*.jpeg", "*.gif", "*.webp", "*.svg", "*.bmp", "*.ico" });
                else if (t == "video/*")
                    exts.AddRange(new[] { "*.mp4", "*.webm", "*.mov", "*.avi", "*.mkv" });
                else if (t == "audio/*")
                    exts.AddRange(new[] { "*.mp3", "*.wav", "*.ogg", "*.flac", "*.m4a", "*.aac" });
                else if (t == "text/*")
                    exts.AddRange(new[] { "*.txt", "*.csv", "*.md", "*.json", "*.xml", "*.html", "*.log" });
                else if (Regex.IsMatch(t, @"^\.[a-z0-9]{1,16}$"))
                    exts.Add("*" + t);
                else if (t == "application/pdf")
                    exts.Add("*.pdf");
                else if (t == "application/zip")
                    exts.Add("*.zip");
            }

            if (exts.Count == 0)
            {
                return new[] { allSpec };
            }

            string pattern = string.Join(";", new HashSet<string>(exts, StringComparer.OrdinalIgnoreCase));
            return new[]
            {
                new FilterSpec { Label = "允许的文件 (" + pattern + ")", Pattern = pattern },
                allSpec
            };
        }

        private static string GuessMimeType(string ext)
        {
            if (string.IsNullOrEmpty(ext)) return "";
            switch (ext.ToLowerInvariant())
            {
                case ".png": return "image/png";
                case ".jpg":
                case ".jpeg": return "image/jpeg";
                case ".gif": return "image/gif";
                case ".webp": return "image/webp";
                case ".svg": return "image/svg+xml";
                case ".bmp": return "image/bmp";
                case ".ico": return "image/x-icon";
                case ".pdf": return "application/pdf";
                case ".txt": return "text/plain";
                case ".csv": return "text/csv";
                case ".json": return "application/json";
                case ".xml": return "application/xml";
                case ".html":
                case ".htm": return "text/html";
                case ".md": return "text/markdown";
                case ".doc": return "application/msword";
                case ".docx": return "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
                case ".xls": return "application/vnd.ms-excel";
                case ".xlsx": return "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
                case ".ppt": return "application/vnd.ms-powerpoint";
                case ".pptx": return "application/vnd.openxmlformats-officedocument.presentationml.presentation";
                case ".zip": return "application/zip";
                case ".7z": return "application/x-7z-compressed";
                case ".rar": return "application/vnd.rar";
                case ".gz": return "application/gzip";
                case ".mp3": return "audio/mpeg";
                case ".wav": return "audio/wav";
                case ".ogg": return "audio/ogg";
                case ".mp4": return "video/mp4";
                case ".webm": return "video/webm";
                case ".mov": return "video/quicktime";
                default: return "application/octet-stream";
            }
        }

        private static Dictionary<string, string> LoadFolders()
        {
            lock (StoreLock)
            {
                try
                {
                    if (!File.Exists(StorePath))
                    {
                        _foldersCache = new Dictionary<string, string>(StringComparer.Ordinal);
                        _storeLastWriteUtc = DateTime.MinValue;
                        return _foldersCache;
                    }

                    DateTime lastWrite = File.GetLastWriteTimeUtc(StorePath);
                    if (_foldersCache != null && lastWrite == _storeLastWriteUtc)
                    {
                        return _foldersCache;
                    }

                    string text = File.ReadAllText(StorePath, Encoding.UTF8);
                    var data = Json.Deserialize<Dictionary<string, string>>(text);
                    _foldersCache = data != null
                        ? new Dictionary<string, string>(data, StringComparer.Ordinal)
                        : new Dictionary<string, string>(StringComparer.Ordinal);
                    _storeLastWriteUtc = lastWrite;
                    return _foldersCache;
                }
                catch
                {
                    // Preserve any already-cached folders rather than resetting to empty on a transient read error
                    if (_foldersCache != null) return _foldersCache;
                    return new Dictionary<string, string>(StringComparer.Ordinal);
                }
            }
        }

        private static string GetFolder(string matchKey)
        {
            lock (StoreLock)
            {
                var map = LoadFolders();
                string val;
                return map.TryGetValue(matchKey, out val) ? val : "";
            }
        }

        private static Dictionary<string, string> SnapshotFolders()
        {
            lock (StoreLock)
            {
                return new Dictionary<string, string>(LoadFolders(), StringComparer.Ordinal);
            }
        }

        private static void SetFolder(string matchKey, string folder)
        {
            lock (StoreLock)
            {
                var map = LoadFolders();
                map[matchKey] = folder;
                SaveFoldersLocked(map);
            }
        }

        private static void DeleteFolder(string matchKey)
        {
            lock (StoreLock)
            {
                var map = LoadFolders();
                if (map.Remove(matchKey))
                {
                    SaveFoldersLocked(map);
                }
            }
        }

        private static void ClearAllFolders()
        {
            lock (StoreLock)
            {
                _foldersCache = new Dictionary<string, string>(StringComparer.Ordinal);
                SaveFoldersLocked(_foldersCache);
            }
        }

        private static void WriteFileSafe(string targetPath, string content)
        {
            Directory.CreateDirectory(DataDir);
            string tmp = targetPath + ".tmp";
            try
            {
                File.WriteAllText(tmp, content, Encoding.UTF8);
                if (File.Exists(targetPath))
                {
                    File.Delete(targetPath);
                }
                File.Move(tmp, targetPath);
            }
            catch
            {
                File.WriteAllText(targetPath, content, Encoding.UTF8);
                try { if (File.Exists(tmp)) File.Delete(tmp); } catch { }
            }
        }

        private static void SaveFoldersLocked(Dictionary<string, string> folders)
        {
            WriteFileSafe(StorePath, Json.Serialize(folders));
            _storeLastWriteUtc = File.GetLastWriteTimeUtc(StorePath);
        }

        private static Dictionary<string, object> LoadSettings()
        {
            lock (StoreLock)
            {
                try
                {
                    if (!File.Exists(SettingsPath)) return null;
                    string text = File.ReadAllText(SettingsPath, Encoding.UTF8);
                    return Json.Deserialize<Dictionary<string, object>>(text);
                }
                catch
                {
                    return null;
                }
            }
        }

        private static void SaveSettings(Dictionary<string, object> settings)
        {
            lock (StoreLock)
            {
                try
                {
                    WriteFileSafe(SettingsPath, Json.Serialize(settings));
                }
                catch { }
            }
        }

        private static string GetString(Dictionary<string, object> dict, string key)
        {
            object val;
            if (dict.TryGetValue(key, out val) && val != null) return val.ToString();
            return "";
        }

        private static bool GetBool(Dictionary<string, object> dict, string key)
        {
            object val;
            if (dict.TryGetValue(key, out val) && val is bool) return (bool)val;
            return false;
        }

        private static string ReadMessage()
        {
            byte[] lenBytes = ReadExact(4);
            if (lenBytes == null) return null;
            int length = BitConverter.ToInt32(lenBytes, 0);
            if (length <= 0 || length > 16 * 1024 * 1024) return null;

            byte[] msgBytes = ReadExact(length);
            if (msgBytes == null) return null;
            return Encoding.UTF8.GetString(msgBytes);
        }

        private static byte[] ReadExact(int count)
        {
            byte[] buf = new byte[count];
            int offset = 0;
            while (offset < count)
            {
                int n = _stdin.Read(buf, offset, count - offset);
                if (n <= 0) return null;
                offset += n;
            }
            return buf;
        }

        private static void WriteMessage(object payload)
        {
            string json = Json.Serialize(payload);
            byte[] bytes = Encoding.UTF8.GetBytes(json);
            byte[] lenBytes = BitConverter.GetBytes(bytes.Length);
            lock (StdoutLock)
            {
                _stdout.Write(lenBytes, 0, 4);
                _stdout.Write(bytes, 0, bytes.Length);
                _stdout.Flush();
            }
        }
    }
}
