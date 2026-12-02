import Foundation

@main struct DownloadTargetCheck {
    static func main() throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent("pip-download-test-\(UUID())")
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: false)
        defer { try? FileManager.default.removeItem(at: directory) }
        let path = directory.appendingPathComponent("result.txt")

        func stage(_ text: String) throws -> DownloadTarget {
            let target = try DownloadTarget(path)
            try text.write(to: target.temporary, atomically: false, encoding: .utf8)
            return target
        }
        func read(_ url: URL) throws -> String { try String(contentsOf: url, encoding: .utf8) }
        func checkAlternate(_ alternate: URL?, original: String, downloaded: String) throws {
            let contents = try read(path)
            precondition(contents == original, "the original file was overwritten")
            guard let alternate = alternate else { fatalError("the alternate download is missing") }
            let copy = try read(alternate)
            precondition(alternate.pathExtension == "txt" && copy == downloaded, "the alternate download is invalid")
        }

        let first = try stage("first download")
        let second = try stage("second download")
        let newFile = try first.save()
        let firstContents = try read(path)
        precondition(newFile == nil && firstContents == "first download", "new file was not saved")
        try checkAlternate(second.save(), original: "first download", downloaded: "second download")

        let replacement = try stage("confirmed replacement").save()
        let replacementContents = try read(path)
        precondition(replacement == nil && replacementContents == "confirmed replacement", "confirmed replacement failed")

        let changed = try stage("other download")
        try "edited during download".write(to: path, atomically: false, encoding: .utf8)
        try checkAlternate(changed.save(), original: "edited during download", downloaded: "other download")

        let removed = try stage("discarded download")
        removed.discard()
        let finalContents = try read(path)
        precondition(!FileManager.default.fileExists(atPath: removed.temporary.path) && finalContents == "edited during download",
                     "discard changed the destination")
        print("macOS download destinations preserve concurrent files and allow confirmed replacement.")
    }
}
