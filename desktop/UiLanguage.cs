using System;
using System.Collections.Generic;
using System.IO;
using System.Web.Script.Serialization;
using System.Windows.Forms;
using Microsoft.Win32;

internal static class UiLanguage
{
    private const string Key = @"HKEY_CURRENT_USER\Software\Pip";
    private static readonly Dictionary<string, string> English = Load();
    internal static bool IsEnglish = (Registry.GetValue(Key, "InterfaceLanguage", null) as string) == "en";
    private static event Action Changed;

    private static Dictionary<string, string> Load()
    {
        var path = Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "web", "en.json");
        if (!File.Exists(path)) return new Dictionary<string, string>();
        return new JavaScriptSerializer().Deserialize<Dictionary<string, string>>(File.ReadAllText(path));
    }

    internal static string Text(string source)
    {
        string value;
        string key = source.Trim();
        if (!IsEnglish || key.Length == 0 || !English.TryGetValue(key, out value)) return source;
        return source.Replace(key, value);
    }

    internal static void BindCaption(Control control)
    {
        if (control is TextBoxBase || control is ComboBox) return;
        string source = control.Text;
        if (IsEnglish) {
            foreach (var entry in English) {
                if (entry.Value == control.Text) { source = entry.Key; break; }
            }
        }
        if (!English.ContainsKey(source)) return;
        string lastCaption = control.Text;
        Action refresh = () => {
            if (control.Text != lastCaption) return;
            lastCaption = Text(source);
            control.Text = lastCaption;
        };
        Changed += refresh;
        control.Disposed += (sender, args) => Changed -= refresh;
    }

    internal static void Select(bool english)
    {
        if (english == IsEnglish) return;
        IsEnglish = english;
        Registry.SetValue(Key, "InterfaceLanguage", english ? "en" : "zh-CN");
        if (Changed != null) Changed();
    }
}
