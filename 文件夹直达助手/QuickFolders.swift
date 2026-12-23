import Cocoa

struct FolderEntry: Codable {
    var name: String
    var path: String
}

struct FolderGroup: Codable {
    var title: String
    var items: [FolderEntry]
}

struct AppConfig: Codable {
    var recentSpreadsheetLimit: Int
    var folderRecentFilesLimit: Int
    var groups: [FolderGroup]

    static func defaultConfig() -> AppConfig {
        AppConfig(
            recentSpreadsheetLimit: 8,
            folderRecentFilesLimit: 8,
            groups: [
                FolderGroup(title: "常用文件夹", items: [
                    FolderEntry(name: "下载", path: "~/Downloads"),
                    FolderEntry(name: "工作流", path: "~/Desktop/工作流")
                ])
            ]
        )
    }
}

enum AppPaths {
    static var programFilesDir: URL {
        let bundleURL = Bundle.main.bundleURL.standardizedFileURL
        if bundleURL.pathExtension.lowercased() == "app" {
            return bundleURL.deletingLastPathComponent()
        }
        return URL(fileURLWithPath: CommandLine.arguments[0]).standardizedFileURL.deletingLastPathComponent()
    }

    static var configURL: URL {
        programFilesDir.appendingPathComponent("folders.json")
    }
}

struct ScannedFile {
    let url: URL
    let name: String
    let parentLabel: String
    let modified: Date
}

struct ScannedSubfolder {
    let url: URL
    let name: String
    let modified: Date
}

enum Scanner {
    static let spreadsheetExts: Set<String> = ["xlsx", "xls", "xlsm", "csv", "numbers"]
    static let ignoredDirNames: Set<String> = [
        ".git", "node_modules", "__pycache__", ".venv", "venv", "程序文件", ".Trash"
    ]

    static func expandPath(_ raw: String) -> URL {
        let expanded = (raw as NSString).expandingTildeInPath
        return URL(fileURLWithPath: expanded).standardizedFileURL
    }

    static func contractPath(_ url: URL) -> String {
        let home = FileManager.default.homeDirectoryForCurrentUser.path
        let path = url.path
        if path.hasPrefix(home) {
            return "~" + String(path.dropFirst(home.count))
        }
        return path
    }

    static func isIgnoredFileName(_ name: String) -> Bool {
        if name.hasPrefix(".") || name.hasPrefix("~$") || name.hasPrefix("~WRL") || name.hasPrefix(".~lock") {
            return true
        }
        let lower = name.lowercased()
        if lower == "desktop.ini" || lower == "thumbs.db" || lower == "icon\r" {
            return true
        }
        return false
    }

    static func isIgnoredDir(_ url: URL) -> Bool {
        let name = url.lastPathComponent
        if name.hasPrefix(".") || ignoredDirNames.contains(name) {
            return true
        }
        let ext = url.pathExtension.lowercased()
        if ["app", "bundle", "pkg", "framework", "xcodeproj", "xcworkspace", "rtfd", "pages", "key", "numbers"].contains(ext) {
            return true
        }
        return false
    }

    static func scanFiles(in root: URL, maxDepth: Int, onlySpreadsheets: Bool, labelOverride: String? = nil) -> [ScannedFile] {
        let fm = FileManager.default
        guard fm.fileExists(atPath: root.path) else { return [] }

        var results: [ScannedFile] = []
        let keys: [URLResourceKey] = [.isDirectoryKey, .isRegularFileKey, .contentModificationDateKey, .isHiddenKey]

        func walk(_ dir: URL, depth: Int) {
            guard let items = try? fm.contentsOfDirectory(at: dir, includingPropertiesForKeys: keys, options: [.skipsHiddenFiles]) else {
                return
            }
            for item in items {
                let name = item.lastPathComponent
                if isIgnoredFileName(name) { continue }
                guard let values = try? item.resourceValues(forKeys: Set(keys)) else { continue }
                if values.isHidden == true { continue }

                if values.isDirectory == true {
                    if depth < maxDepth && !isIgnoredDir(item) {
                        walk(item, depth: depth + 1)
                    }
                } else if values.isRegularFile == true {
                    let ext = item.pathExtension.lowercased()
                    if onlySpreadsheets && !spreadsheetExts.contains(ext) {
                        continue
                    }
                    let mtime = values.contentModificationDate ?? Date.distantPast
                    let parentName: String
                    if let override = labelOverride {
                        parentName = (depth == 1) ? override : "\(override)/\(dir.lastPathComponent)"
                    } else {
                        parentName = dir.lastPathComponent
                    }
                    results.append(ScannedFile(url: item, name: name, parentLabel: parentName, modified: mtime))
                }
            }
        }

        walk(root, depth: 1)
        return results
    }

    static func latestSubfolder(in root: URL) -> ScannedSubfolder? {
        let fm = FileManager.default
        let keys: [URLResourceKey] = [.isDirectoryKey, .contentModificationDateKey, .isHiddenKey]
        guard let items = try? fm.contentsOfDirectory(at: root, includingPropertiesForKeys: keys, options: [.skipsHiddenFiles]) else {
            return nil
        }

        var best: ScannedSubfolder?
        for item in items {
            if isIgnoredDir(item) { continue }
            guard let values = try? item.resourceValues(forKeys: Set(keys)),
                  values.isDirectory == true,
                  values.isHidden != true else { continue }

            var latestDate = values.contentModificationDate ?? Date.distantPast
            if let children = try? fm.contentsOfDirectory(at: item, includingPropertiesForKeys: [.contentModificationDateKey, .isRegularFileKey], options: [.skipsHiddenFiles]) {
                for child in children {
                    if isIgnoredFileName(child.lastPathComponent) { continue }
                    if let cv = try? child.resourceValues(forKeys: [.contentModificationDateKey, .isRegularFileKey]),
                       cv.isRegularFile == true,
                       let d = cv.contentModificationDate,
                       d > latestDate {
                        latestDate = d
                    }
                }
            }

            let candidate = ScannedSubfolder(url: item, name: item.lastPathComponent, modified: latestDate)
            if best == nil || candidate.modified > best!.modified {
                best = candidate
            }
        }
        return best
    }

    static func recentSpreadsheets(config: AppConfig) -> [ScannedFile] {
        var all: [ScannedFile] = []
        let desktop = expandPath("~/Desktop")
        let downloads = expandPath("~/Downloads")
        all.append(contentsOf: scanFiles(in: desktop, maxDepth: 1, onlySpreadsheets: true, labelOverride: "桌面"))
        all.append(contentsOf: scanFiles(in: downloads, maxDepth: 1, onlySpreadsheets: true, labelOverride: "下载"))

        var visited: Set<String> = [desktop.path, downloads.path]
        for group in config.groups {
            for entry in group.items {
                let url = expandPath(entry.path)
                if visited.contains(url.path) { continue }
                visited.insert(url.path)
                all.append(contentsOf: scanFiles(in: url, maxDepth: 2, onlySpreadsheets: true, labelOverride: entry.name))
            }
        }

        var seenPaths: Set<String> = []
        let deduped = all
            .sorted { $0.modified > $1.modified }
            .filter { file in
                if seenPaths.contains(file.url.path) { return false }
                seenPaths.insert(file.url.path)
                return true
            }
        return Array(deduped.prefix(max(1, config.recentSpreadsheetLimit)))
    }
}

final class AppDelegate: NSObject, NSApplicationDelegate, NSMenuDelegate {
    private var statusItem: NSStatusItem!
    private var mainMenu: NSMenu!

    private var configURL: URL { AppPaths.configURL }

    private let dateFormatter: DateFormatter = {
        let df = DateFormatter()
        df.dateFormat = "MM-dd HH:mm"
        return df
    }()

    func applicationDidFinishLaunching(_ notification: Notification) {
        if let bundleID = Bundle.main.bundleIdentifier {
            let others = NSRunningApplication.runningApplications(withBundleIdentifier: bundleID)
                .filter { $0 != NSRunningApplication.current }
            if !others.isEmpty {
                NSApp.terminate(nil)
                return
            }
        }

        ensureConfigExists()
        statusItem = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
        if let button = statusItem.button {
            if let img = NSImage(systemSymbolName: "folder.fill", accessibilityDescription: "文件夹直达") {
                img.isTemplate = true
                button.image = img
            } else {
                button.title = "📂"
            }
            button.toolTip = "文件夹与表格直达助手"
        }

        mainMenu = NSMenu()
        mainMenu.delegate = self
        statusItem.menu = mainMenu
    }

    private func ensureConfigExists() {
        let fm = FileManager.default
        if !fm.fileExists(atPath: configURL.path) {
            saveConfig(AppConfig.defaultConfig())
        }
    }

    private func loadConfig() -> AppConfig {
        guard let data = try? Data(contentsOf: configURL),
              let cfg = try? JSONDecoder().decode(AppConfig.self, from: data) else {
            return AppConfig.defaultConfig()
        }
        return cfg
    }

    private func saveConfig(_ config: AppConfig) {
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.prettyPrinted, .withoutEscapingSlashes]
        if let data = try? encoder.encode(config) {
            try? data.write(to: configURL, options: .atomic)
        }
    }

    private func truncate(_ text: String, maxLen: Int) -> String {
        if text.count <= maxLen { return text }
        let idx = text.index(text.startIndex, offsetBy: maxLen - 1)
        return String(text[..<idx]) + "…"
    }

    func menuWillOpen(_ menu: NSMenu) {
        rebuildMenu()
    }

    private func rebuildMenu() {
        mainMenu.removeAllItems()
        let config = loadConfig()

        let recentHeader = NSMenuItem(title: "最近修改的表格（点击直接打开 · 按住⌥定位）", action: nil, keyEquivalent: "")
        recentHeader.isEnabled = false
        mainMenu.addItem(recentHeader)

        let recentSheets = Scanner.recentSpreadsheets(config: config)
        if recentSheets.isEmpty {
            let empty = NSMenuItem(title: "  （暂无最近表格）", action: nil, keyEquivalent: "")
            empty.isEnabled = false
            mainMenu.addItem(empty)
        } else {
            for file in recentSheets {
                let title = "\(truncate(file.name, maxLen: 34))  [\(truncate(file.parentLabel, maxLen: 14)) · \(dateFormatter.string(from: file.modified))]"
                let openItem = NSMenuItem(title: title, action: #selector(openPathAction(_:)), keyEquivalent: "")
                openItem.target = self
                openItem.representedObject = file.url
                openItem.toolTip = file.url.path
                openItem.image = iconForPath(file.url.path, size: 15)
                mainMenu.addItem(openItem)

                let revealItem = NSMenuItem(title: "在 Finder 中显示：\(truncate(file.name, maxLen: 32))", action: #selector(revealPathAction(_:)), keyEquivalent: "")
                revealItem.target = self
                revealItem.representedObject = file.url
                revealItem.isAlternate = true
                revealItem.keyEquivalentModifierMask = [.option]
                mainMenu.addItem(revealItem)
            }
        }

        for group in config.groups {
            mainMenu.addItem(NSMenuItem.separator())
            let header = NSMenuItem(title: group.title, action: nil, keyEquivalent: "")
            header.isEnabled = false
            mainMenu.addItem(header)

            for entry in group.items {
                let folderURL = Scanner.expandPath(entry.path)
                let exists = FileManager.default.fileExists(atPath: folderURL.path)

                let folderItem = NSMenuItem(title: exists ? entry.name : "\(entry.name)（路径不存在）", action: nil, keyEquivalent: "")
                folderItem.image = iconForPath(exists ? folderURL.path : "/System/Library/CoreServices/CoreTypes.bundle/Contents/Resources/GenericFolderIcon.icns", size: 15)
                folderItem.toolTip = folderURL.path

                if exists {
                    let sub = buildFolderSubmenu(entry: entry, folderURL: folderURL, limit: config.folderRecentFilesLimit)
                    folderItem.submenu = sub
                } else {
                    folderItem.isEnabled = false
                }
                mainMenu.addItem(folderItem)
            }
        }

        mainMenu.addItem(NSMenuItem.separator())

        let openDesktop = NSMenuItem(title: "打开桌面", action: #selector(openPathAction(_:)), keyEquivalent: "")
        openDesktop.target = self
        openDesktop.representedObject = Scanner.expandPath("~/Desktop")
        openDesktop.image = NSImage(systemSymbolName: "menubar.dock.rectangle", accessibilityDescription: nil)
        mainMenu.addItem(openDesktop)

        let addFolder = NSMenuItem(title: "添加文件夹到清单…", action: #selector(addFolderAction), keyEquivalent: "")
        addFolder.target = self
        addFolder.image = NSImage(systemSymbolName: "folder.badge.plus", accessibilityDescription: nil)
        mainMenu.addItem(addFolder)

        let editConfig = NSMenuItem(title: "编辑目录清单 (folders.json)", action: #selector(editConfigAction), keyEquivalent: "")
        editConfig.target = self
        editConfig.image = NSImage(systemSymbolName: "slider.horizontal.3", accessibilityDescription: nil)
        mainMenu.addItem(editConfig)

        mainMenu.addItem(NSMenuItem.separator())

        let quitItem = NSMenuItem(title: "退出直达助手", action: #selector(quitAction), keyEquivalent: "q")
        quitItem.target = self
        mainMenu.addItem(quitItem)
    }

    private func buildFolderSubmenu(entry: FolderEntry, folderURL: URL, limit: Int) -> NSMenu {
        let sub = NSMenu(title: entry.name)

        let openMain = NSMenuItem(title: "打开「\(entry.name)」文件夹", action: #selector(openPathAction(_:)), keyEquivalent: "")
        openMain.target = self
        openMain.representedObject = folderURL
        openMain.image = NSImage(systemSymbolName: "folder", accessibilityDescription: nil)
        sub.addItem(openMain)

        if let latestDir = Scanner.latestSubfolder(in: folderURL) {
            let openLatest = NSMenuItem(title: "直达最新子夹：\(truncate(latestDir.name, maxLen: 26))", action: #selector(openPathAction(_:)), keyEquivalent: "")
            openLatest.target = self
            openLatest.representedObject = latestDir.url
            openLatest.toolTip = latestDir.url.path
            openLatest.image = NSImage(systemSymbolName: "bolt.fill", accessibilityDescription: nil)
            sub.addItem(openLatest)
        }

        let copyPath = NSMenuItem(title: "复制路径（文件框按 ⌘⇧G 粘贴）", action: #selector(copyPathAction(_:)), keyEquivalent: "")
        copyPath.target = self
        copyPath.representedObject = folderURL.path
        copyPath.image = NSImage(systemSymbolName: "doc.on.doc", accessibilityDescription: nil)
        sub.addItem(copyPath)

        sub.addItem(NSMenuItem.separator())

        let depth = (folderURL.path == Scanner.expandPath("~/Downloads").path) ? 1 : 2
        let files = Scanner.scanFiles(in: folderURL, maxDepth: depth, onlySpreadsheets: false)
            .sorted { $0.modified > $1.modified }
            .prefix(max(1, limit))

        if files.isEmpty {
            let empty = NSMenuItem(title: "（暂无近期文件）", action: nil, keyEquivalent: "")
            empty.isEnabled = false
            sub.addItem(empty)
        } else {
            let tip = NSMenuItem(title: "最近文件（点开 · 按住⌥定位）", action: nil, keyEquivalent: "")
            tip.isEnabled = false
            sub.addItem(tip)

            for file in files {
                let relFolder = file.url.deletingLastPathComponent().path == folderURL.path ? "" : "[\(truncate(file.parentLabel, maxLen: 12))] "
                let title = "\(relFolder)\(truncate(file.name, maxLen: 34))  (\(dateFormatter.string(from: file.modified)))"
                let item = NSMenuItem(title: title, action: #selector(openPathAction(_:)), keyEquivalent: "")
                item.target = self
                item.representedObject = file.url
                item.toolTip = file.url.path
                item.image = iconForPath(file.url.path, size: 15)
                sub.addItem(item)

                let reveal = NSMenuItem(title: "在 Finder 中显示：\(truncate(file.name, maxLen: 30))", action: #selector(revealPathAction(_:)), keyEquivalent: "")
                reveal.target = self
                reveal.representedObject = file.url
                reveal.isAlternate = true
                reveal.keyEquivalentModifierMask = [.option]
                sub.addItem(reveal)
            }
        }

        return sub
    }

    private func iconForPath(_ path: String, size: CGFloat) -> NSImage {
        let icon = NSWorkspace.shared.icon(forFile: path)
        icon.size = NSSize(width: size, height: size)
        return icon
    }

    @objc private func openPathAction(_ sender: NSMenuItem) {
        guard let url = sender.representedObject as? URL else { return }
        NSWorkspace.shared.open(url)
    }

    @objc private func revealPathAction(_ sender: NSMenuItem) {
        guard let url = sender.representedObject as? URL else { return }
        NSWorkspace.shared.activateFileViewerSelecting([url])
    }

    @objc private func copyPathAction(_ sender: NSMenuItem) {
        guard let path = sender.representedObject as? String else { return }
        let pb = NSPasteboard.general
        pb.clearContents()
        pb.setString(path, forType: .string)
    }

    @objc private func addFolderAction() {
        NSApp.activate(ignoringOtherApps: true)
        let panel = NSOpenPanel()
        panel.title = "选择要加入直达菜单的文件夹"
        panel.canChooseFiles = false
        panel.canChooseDirectories = true
        panel.allowsMultipleSelection = false
        panel.directoryURL = Scanner.expandPath("~/Desktop")

        if panel.runModal() == .OK, let url = panel.url {
            var config = loadConfig()
            let contracted = Scanner.contractPath(url)
            let name = url.lastPathComponent
            let exists = config.groups.flatMap { $0.items }.contains {
                Scanner.expandPath($0.path).path == url.standardizedFileURL.path
            }
            if !exists {
                if config.groups.isEmpty {
                    config.groups.append(FolderGroup(title: "核心业务", items: []))
                }
                config.groups[0].items.append(FolderEntry(name: name, path: contracted))
                saveConfig(config)
            }
        }
    }

    @objc private func editConfigAction() {
        ensureConfigExists()
        NSWorkspace.shared.open(configURL)
    }

    @objc private func quitAction() {
        NSApp.terminate(nil)
    }
}

// MARK: - CLI Self-Test Mode
if CommandLine.arguments.contains("--self-test") {
    let cfgURL = AppPaths.configURL
    let start = CFAbsoluteTimeGetCurrent()
    let config: AppConfig
    if FileManager.default.fileExists(atPath: cfgURL.path) {
        do {
            config = try JSONDecoder().decode(AppConfig.self, from: Data(contentsOf: cfgURL))
        } catch {
            fputs("无法读取目录清单，请检查 folders.json 的格式和权限。\n", stderr)
            exit(1)
        }
    } else {
        config = AppConfig.defaultConfig()
        print("未配置 folders.json，使用默认目录进行只读自检。")
    }
    let sheets = Scanner.recentSpreadsheets(config: config)
    let elapsedMs = (CFAbsoluteTimeGetCurrent() - start) * 1000.0

    print("Config path: \(cfgURL.path)")
    print(String(format: "Config loaded OK. Scan elapsed: %.1f ms", elapsedMs))
    print("=== Recent Spreadsheets (\(sheets.count)) ===")
    for s in sheets {
        print("  - \(s.name) [\(s.parentLabel)]")
    }
    print("=== Folder Check & Latest Subfolder ===")
    for g in config.groups {
        for item in g.items {
            let u = Scanner.expandPath(item.path)
            let ok = FileManager.default.fileExists(atPath: u.path)
            let latest = ok ? (Scanner.latestSubfolder(in: u)?.name ?? "(无子夹)") : "MISSING"
            print("  - \(item.name): exists=\(ok), latestSubfolder=\(latest)")
        }
    }
    exit(0)
}

// MARK: - App Main
let app = NSApplication.shared
app.setActivationPolicy(.accessory)
let delegate = AppDelegate()
app.delegate = delegate
app.run()
