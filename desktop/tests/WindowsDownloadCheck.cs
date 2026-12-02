using System;
using System.IO;

public static class WindowsDownloadCheck
{
    public static void Run(string scratch)
    {
        string path = Path.Combine(scratch, "result.txt");
        var first = Stage(path, "first download");
        var second = Stage(path, "second download");
        Check(first.Save() == null && File.ReadAllText(path) == "first download", "new file was not saved");
        CheckAlternate(second.Save(), path, "first download", "second download");

        var replace = Stage(path, "confirmed replacement");
        Check(replace.Save() == null && File.ReadAllText(path) == "confirmed replacement", "confirmed replacement failed");

        var changed = Stage(path, "other download");
        File.WriteAllText(path, "edited during download");
        CheckAlternate(changed.Save(), path, "edited during download", "other download");

        var removed = Stage(path, "discarded download");
        removed.Discard();
        Check(!File.Exists(removed.Temporary) && File.ReadAllText(path) == "edited during download", "discard changed the destination");
        Console.WriteLine("Windows download destinations preserve concurrent files and allow confirmed replacement.");
    }

    static DownloadTarget Stage(string path, string text)
    {
        var target = new DownloadTarget(path);
        File.WriteAllText(target.Temporary, text);
        return target;
    }

    static void CheckAlternate(string alternate, string path, string original, string downloaded)
    {
        Check(File.ReadAllText(path) == original, "the original file was overwritten");
        Check(alternate != null && Path.GetExtension(alternate) == ".txt" && File.ReadAllText(alternate) == downloaded,
            "the alternate download is missing");
    }

    static void Check(bool condition, string failure)
    {
        if (!condition) throw new InvalidOperationException(failure);
    }
}
