import Darwin
import Foundation

struct DownloadTarget {
    let temporary: URL
    private let destination: URL
    private let confirmedFile: FileVersion?

    init(_ destination: URL) throws {
        self.destination = destination
        confirmedFile = try FileVersion.read(destination)
        temporary = destination.deletingLastPathComponent()
            .appendingPathComponent(".pip-\(UUID().uuidString).download")
    }

    // Returns the alternate path when the confirmed destination changed during the transfer.
    func save() throws -> URL? {
        let current = try FileVersion.read(destination)
        if current == nil {
            if try moveWithoutReplacing(to: destination) { return nil }
        } else if current == confirmedFile, current?.isRegular == true {
            _ = try FileManager.default.replaceItemAt(destination, withItemAt: temporary)
            return nil
        }

        let ext = destination.pathExtension
        let name = "Pip-\(UUID().uuidString)" + (ext.isEmpty || ext.utf8.count > 32 ? "" : "." + ext)
        let alternate = destination.deletingLastPathComponent().appendingPathComponent(name)
        guard try moveWithoutReplacing(to: alternate) else { throw POSIXError(.EEXIST) }
        return alternate
    }

    func discard() {
        try? FileManager.default.removeItem(at: temporary)
    }

    private func moveWithoutReplacing(to target: URL) throws -> Bool {
        if renamex_np(temporary.path, target.path, UInt32(RENAME_EXCL)) == 0 { return true }
        let code = errno
        if code == ENOTSUP || code == EINVAL {
            // Some volumes lack exclusive rename. FileManager refuses to copy over an existing file.
            do { try FileManager.default.copyItem(at: temporary, to: target) }
            catch let error as CocoaError where error.code == .fileWriteFileExists { return false }
            discard()
            return true
        }
        if code == EEXIST { return false }
        throw POSIXError(POSIXErrorCode(rawValue: code) ?? .EIO)
    }
}

private struct FileVersion: Equatable {
    let device: dev_t
    let inode: ino_t
    let size: off_t
    let modifiedSeconds: Int
    let modifiedNanoseconds: Int
    let changedSeconds: Int
    let changedNanoseconds: Int
    let isRegular: Bool

    static func read(_ url: URL) throws -> FileVersion? {
        var info = stat()
        guard lstat(url.path, &info) == 0 else {
            let code = errno
            if code == ENOENT { return nil }
            throw POSIXError(POSIXErrorCode(rawValue: code) ?? .EIO)
        }
        return FileVersion(device: info.st_dev, inode: info.st_ino, size: info.st_size,
                           modifiedSeconds: info.st_mtimespec.tv_sec, modifiedNanoseconds: info.st_mtimespec.tv_nsec,
                           changedSeconds: info.st_ctimespec.tv_sec, changedNanoseconds: info.st_ctimespec.tv_nsec,
                           isRegular: (info.st_mode & mode_t(S_IFMT)) == mode_t(S_IFREG))
    }
}
