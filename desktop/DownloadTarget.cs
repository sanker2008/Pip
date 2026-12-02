using System;
using System.ComponentModel;
using System.IO;
using System.Runtime.InteropServices;
using Microsoft.Win32.SafeHandles;

internal sealed class DownloadTarget
{
    readonly string destination;
    readonly FileVersion? confirmedFile;
    internal readonly string Temporary;

    internal DownloadTarget(string destination)
    {
        this.destination = destination;
        confirmedFile = ReadVersion(destination);
        Temporary = Path.Combine(Path.GetDirectoryName(destination), ".pip-" + Guid.NewGuid().ToString("N") + ".download");
    }

    // Returns the alternate path when the confirmed destination changed during the transfer.
    internal string Save()
    {
        var current = ReadVersion(destination);
        if (!current.HasValue)
        {
            if (MoveFileEx(Temporary, destination, 0)) return null;
            int code = Marshal.GetLastWin32Error();
            if (code != 80 && code != 183) throw new Win32Exception(code); // ERROR_FILE_EXISTS, ERROR_ALREADY_EXISTS
        }
        else if (confirmedFile.HasValue && current.Value.Matches(confirmedFile.Value))
        {
            File.Replace(Temporary, destination, null);
            return null;
        }

        string extension = Path.GetExtension(destination);
        string alternate = Path.Combine(Path.GetDirectoryName(destination),
            "Pip-" + Guid.NewGuid().ToString("N") + (extension.Length > 32 ? "" : extension));
        File.Move(Temporary, alternate);
        return alternate;
    }

    internal void Discard()
    {
        try
        {
            File.Delete(Temporary);
            File.Delete(Temporary + ".crdownload");
        }
        catch (IOException) { }
        catch (UnauthorizedAccessException) { }
    }

    static FileVersion? ReadVersion(string path)
    {
        try
        {
            var attributes = File.GetAttributes(path);
            if ((attributes & (FileAttributes.Directory | FileAttributes.ReparsePoint)) != 0)
                return new FileVersion();

            using (var file = File.Open(path, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete))
            {
                FileVersion version;
                if (!GetFileInformationByHandle(file.SafeFileHandle, out version)) throw new Win32Exception();
                return version;
            }
        }
        catch (FileNotFoundException) { return null; }
    }

    [StructLayout(LayoutKind.Sequential)]
    struct FileVersion
    {
        public uint attributes, creationLow, creationHigh, accessLow, accessHigh, writeLow, writeHigh;
        public uint volume, sizeHigh, sizeLow, linkCount, indexHigh, indexLow;

        public bool Matches(FileVersion other)
        {
            return (indexHigh != 0 || indexLow != 0) && volume == other.volume &&
                indexHigh == other.indexHigh && indexLow == other.indexLow &&
                creationHigh == other.creationHigh && creationLow == other.creationLow &&
                writeHigh == other.writeHigh && writeLow == other.writeLow &&
                sizeHigh == other.sizeHigh && sizeLow == other.sizeLow;
        }
    }

    [DllImport("kernel32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    static extern bool GetFileInformationByHandle(SafeFileHandle handle, out FileVersion information);

    [DllImport("kernel32.dll", EntryPoint = "MoveFileExW", CharSet = CharSet.Unicode, SetLastError = true, ExactSpelling = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    static extern bool MoveFileEx(string source, string target, uint flags);
}
