// Part of the Kern3D project (based on Chili3D), under the AGPL-3.0 License.
// See LICENSE file in the project root for full license information.

// Desktop shell for Kern3D: serves the web build from inside the app under a fixed origin
// (kern3d://app) so the projects kept in IndexedDB survive updates, and installs updates
// published as GitHub Releases.

const { app, BrowserWindow, Menu, dialog, net, protocol, session, shell } = require("electron");
const path = require("node:path");
const { pathToFileURL } = require("node:url");

const SCHEME = "kern3d";
const ORIGIN = `${SCHEME}://app`;
const APP_DIR = path.join(__dirname, "app");
const UPDATE_CHECK_INTERVAL_MS = 4 * 60 * 60 * 1000;
const RELEASES_URL = "https://github.com/GenesisHPA/kern3d/releases/latest";
// every release carries the Windows feed, so its version line says what the latest release is
const LATEST_FEED_URL = `${RELEASES_URL}/download/latest.yml`;

/**
 * How this copy was installed: "nsis" (Windows installer), "appimage", "deb"/"rpm" (the
 * package-type file electron-builder leaves in their resources), "archive" (a Windows zip or a
 * Linux tar.gz) or "mac". Only the NSIS installer and the AppImage install updates themselves.
 */
function packageKind() {
    const fs = require("node:fs");
    if (process.platform === "darwin") return "mac";
    if (process.platform === "win32") {
        const uninstaller = path.join(path.dirname(process.execPath), `Uninstall ${app.getName()}.exe`);
        return fs.existsSync(uninstaller) ? "nsis" : "archive";
    }
    if (process.env.APPIMAGE) return "appimage";
    try {
        const type = fs.readFileSync(path.join(process.resourcesPath, "package-type"), "utf8").trim();
        if (type === "deb" || type === "rpm") return type;
    } catch {}
    return "archive";
}

// An AppImage cannot ship the setuid sandbox helper, and Ubuntu 24.04+ blocks the unprivileged
// user-namespace sandbox for unconfined apps — without this the AppImage does not start there.
// A tar.gz unpacked by hand has the same problem (no setuid helper, no AppArmor profile); the
// deb/rpm install both. The window only ever shows the bundled app (outside links open in the browser).
if (process.platform === "linux" && app.isPackaged && ["appimage", "archive"].includes(packageKind())) {
    app.commandLine.appendSwitch("no-sandbox");
}

protocol.registerSchemesAsPrivileged([
    {
        scheme: SCHEME,
        privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true },
    },
]);

/** Maps kern3d://app/<path> to a file of the bundled web build; nothing outside it is reachable. */
function serveBundledApp() {
    protocol.handle(SCHEME, (request) => {
        let relative = decodeURIComponent(new URL(request.url).pathname);
        if (relative === "/" || relative === "") relative = "/index.html";
        const file = path.normalize(path.join(APP_DIR, relative));
        if (!file.startsWith(APP_DIR + path.sep)) {
            return new Response("Not found", { status: 404 });
        }
        return net.fetch(pathToFileURL(file).toString());
    });
}

function isInternal(url) {
    return url.startsWith(`${ORIGIN}/`) || url === ORIGIN;
}

function openExternally(url) {
    if (/^https?:\/\//i.test(url) || /^mailto:/i.test(url)) shell.openExternal(url);
}

/** The page refuses to unload while a document is open; ask instead of silently staying open. */
function confirmCloseWithOpenDocument(win) {
    win.webContents.on("will-prevent-unload", (event) => {
        const choice = dialog.showMessageBoxSync(win, {
            type: "question",
            buttons: ["Закрыть", "Отмена"],
            defaultId: 1,
            cancelId: 1,
            title: "Kern3D",
            message: "Закрыть Kern3D?",
            detail: "Несохранённые изменения в открытых документах будут потеряны.",
        });
        if (choice === 0) event.preventDefault(); // preventDefault here lets the unload proceed
    });
}

/** A serial port as the picker lists it: its name and, for USB adapters, the vendor/product ids. */
function portLabel(port) {
    const ids = port.vendorId ? ` (USB ${port.vendorId}:${port.productId ?? "?"})` : "";
    return `${port.displayName || port.portName || port.portId}${port.portName && port.displayName ? ` — ${port.portName}` : ""}${ids}`;
}

/**
 * Web Serial for the laser workspace (a GRBL engraver on a COM port). Chromium in Electron
 * has no port chooser of its own: the page's `navigator.serial.requestPort()` arrives here
 * as `select-serial-port`, answered with the only port there is, or with the one picked in a
 * small dialog when there are several. Permission is granted to our own origin only.
 */
function enableWebSerial(win) {
    const ses = win.webContents.session ?? session.defaultSession;
    ses.on("select-serial-port", (event, portList, _webContents, callback) => {
        event.preventDefault();
        if (portList.length === 0) {
            dialog.showMessageBox(win, {
                type: "warning",
                title: "Kern3D",
                message: "Последовательные порты не найдены.",
                detail:
                    process.platform === "linux"
                        ? "Подключите гравёр по USB и проверьте, что ваш пользователь в группе dialout " +
                          "(sudo usermod -aG dialout $USER, затем выйдите из системы и войдите снова)."
                        : "Подключите гравёр по USB и проверьте, что установлен драйвер (CH340, CP210x, FTDI).",
            });
            callback("");
            return;
        }
        if (portList.length === 1) {
            callback(portList[0].portId);
            return;
        }
        const buttons = [...portList.map(portLabel), "Отмена"];
        dialog
            .showMessageBox(win, {
                type: "question",
                title: "Kern3D",
                message: "Выберите порт гравёра",
                buttons,
                cancelId: buttons.length - 1,
                noLink: true,
            })
            .then(({ response }) => callback(response < portList.length ? portList[response].portId : ""))
            .catch(() => callback(""));
    });
    // WebUSB for a JCZ (EzCAD) galvo board: the page asks for VID 0x9588 / PID 0x9899 only,
    // so the first device offered is the board; none offered means a driver other than WinUSB
    ses.on("select-usb-device", (event, details, callback) => {
        event.preventDefault();
        if (details.deviceList.length === 0) {
            dialog.showMessageBox(win, {
                type: "warning",
                title: "Kern3D",
                message: "Плата JCZ (EzCAD) не найдена.",
                detail: usbBoardHint(),
            });
            callback();
            return;
        }
        callback(details.deviceList[0].deviceId);
    });
    const allowed = (origin) => isInternal(origin) || origin === ORIGIN;
    ses.setPermissionCheckHandler((_webContents, permission, origin) => {
        if (permission === "serial" || permission === "usb") return allowed(origin);
        return true;
    });
    ses.setDevicePermissionHandler((details) => {
        if (details.deviceType === "serial" || details.deviceType === "usb") return allowed(details.origin);
        return false;
    });
}

/** What to check when the JCZ board is not offered, per system. */
function usbBoardHint() {
    if (process.platform === "linux") {
        return (
            "Подключите станок по USB. Пакеты deb и rpm ставят правило udev для платы (USB 9588:9899); " +
            "для AppImage и tar.gz его нужно добавить самому — см. раздел «Программа Kern3D для компьютера» в справке."
        );
    }
    if (process.platform === "darwin") return "Подключите станок по USB и переподключите кабель.";
    return "Подключите станок по USB. Если установлен драйвер EzCAD (Lmcv4u), замените его на WinUSB программой Zadig (устройство USB\\VID_9588&PID_9899).";
}

/** desktop/scripts/usb-driver.ps1, next to the app when packaged. */
function usbDriverScript() {
    return app.isPackaged
        ? path.join(process.resourcesPath, "usb-driver.ps1")
        : path.join(__dirname, "scripts", "usb-driver.ps1");
}

function runPowerShell(args) {
    const { execFile } = require("node:child_process");
    return new Promise((resolve) => {
        execFile(
            "powershell.exe",
            ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", ...args],
            { windowsHide: true, timeout: 180000 },
            (error, stdout, stderr) => resolve({ error, stdout: String(stdout), stderr: String(stderr) }),
        );
    });
}

function lastJson(text) {
    const line = text.trim().split(/\r?\n/).filter(Boolean).pop() ?? "";
    try {
        return JSON.parse(line);
    } catch {
        return undefined;
    }
}

/**
 * The JCZ board's Windows driver: its status, and a switch to WinUSB or back to EzCAD's own,
 * run by the bundled script with administrator rights (Windows asks the user). Only our own
 * page may ask, and only for these two targets.
 */
function enableUsbDriverSwitch() {
    const { ipcMain } = require("electron");
    const fs = require("node:fs");
    const os = require("node:os");
    const fromApp = (event) => isInternal(event.senderFrame?.url ?? "");
    ipcMain.handle("usb-driver:status", async (event) => {
        if (process.platform !== "win32" || !fromApp(event)) return { found: false, driver: "unsupported" };
        const r = await runPowerShell(["-File", usbDriverScript(), "-Action", "status"]);
        return lastJson(r.stdout) ?? { found: false, driver: "none", error: r.stderr || r.error?.message };
    });
    ipcMain.handle("usb-driver:install", async (event, to) => {
        if (process.platform !== "win32" || !fromApp(event)) return { ok: false, error: "unsupported" };
        if (to !== "winusb" && to !== "ezcad") return { ok: false, error: "bad target" };
        const log = path.join(os.tmpdir(), `kern3d-usb-driver-${Date.now()}.json`);
        const q = (s) => `'${s.replace(/'/g, "''")}'`;
        const inner = ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", `"${usbDriverScript()}"`]
            .concat(["-Action", "install", "-To", to, "-Log", `"${log}"`])
            .map(q)
            .join(",");
        // the elevated copy runs hidden; a refused rights prompt makes Start-Process throw
        const r = await runPowerShell([
            "-Command",
            `try { Start-Process powershell.exe -Verb RunAs -Wait -WindowStyle Hidden -ArgumentList ${inner} -ErrorAction Stop } catch { 'cancelled' }`,
        ]);
        let result;
        try {
            result = JSON.parse(fs.readFileSync(log, "utf8").replace(/^﻿/, ""));
            fs.rmSync(log, { force: true });
        } catch {
            result = {
                ok: false,
                error: r.stdout.includes("cancelled") ? "cancelled" : r.stderr || "no result",
            };
        }
        return result;
    });
}

/**
 * The fonts installed in Windows (the machine's and the user's own), for laser text without a
 * download or the browser's font-access prompt: one upright regular face per family, read from
 * the registry. Only files the registry lists can be read back.
 */
/**
 * «Отправить на станок»: a milling program to the Kern3D CNC station on the local network
 * (its port 8765 takes a job and a ping, nothing else). Sent from here, not the window: the
 * window is a secure page, which may not fetch plain http on the network.
 */
function enableStation() {
    const { ipcMain } = require("electron");
    const fromApp = (event) => isInternal(event.senderFrame?.url ?? "");
    const url = (address, path) => {
        const a = String(address ?? "").trim();
        if (!/^[A-Za-z0-9.-]+(:\d{1,5})?$/.test(a)) return undefined;
        return `http://${/:\d+$/.test(a) ? a : `${a}:8765`}${path}`;
    };
    const call = async (target, init) => {
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), 8000);
        try {
            const r = await net.fetch(target, { ...init, signal: ctrl.signal });
            const body = await r.json().catch(() => ({}));
            return r.ok ? { ok: true, ...body } : { ok: false, error: body.error ?? `HTTP ${r.status}` };
        } catch (e) {
            return { ok: false, error: ctrl.signal.aborted ? "timeout" : String(e?.message ?? e) };
        } finally {
            clearTimeout(timer);
        }
    };
    ipcMain.handle("station:ping", async (event, address) => {
        const target = url(address, "/api/ping");
        if (!fromApp(event) || !target) return { ok: false, error: "address" };
        return call(target, { method: "GET" });
    });
    ipcMain.handle("station:send", async (event, address, name, text) => {
        const target = url(address, "/api/jobs");
        if (!fromApp(event) || !target) return { ok: false, error: "address" };
        if (typeof text !== "string" || text.length === 0 || text.length > 50 * 1024 * 1024)
            return { ok: false, error: "program" };
        return call(target, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ name: String(name ?? "Kern3D").slice(0, 200), text }),
        });
    });
}

function enableSystemFonts() {
    const { ipcMain } = require("electron");
    const fs = require("node:fs");
    const fromApp = (event) => isInternal(event.senderFrame?.url ?? "");
    const STYLE =
        /\b(bold|italic|oblique|light|semilight|semibold|demibold|thin|extralight|ultralight|medium|heavy)\b/i;
    let families; // Map family -> file
    const load = async () => {
        if (families !== undefined) return families;
        families = new Map();
        if (process.platform !== "win32") return families;
        const keys = [
            "HKLM:\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion\\Fonts",
            "HKCU:\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion\\Fonts",
        ];
        const script =
            "[Console]::OutputEncoding=[Text.Encoding]::UTF8; $o=@(); " +
            keys
                .map(
                    (k) =>
                        `$p=Get-ItemProperty '${k}' -ErrorAction SilentlyContinue; if($p){$p.PSObject.Properties | ` +
                        "Where-Object { $_.Name -notlike 'PS*' } | ForEach-Object { $o += ,@($_.Name, [string]$_.Value) }};",
                )
                .join(" ") +
            " ConvertTo-Json -Compress -InputObject $o";
        const r = await runPowerShell(["-Command", script]);
        let rows = [];
        try {
            rows = JSON.parse(r.stdout.trim() || "[]");
        } catch {
            rows = [];
        }
        const dir = path.join(process.env.WINDIR ?? "C:\\Windows", "Fonts");
        for (const [name, value] of rows) {
            if (typeof name !== "string" || typeof value !== "string") continue;
            if (!/\.(ttf|otf)$/i.test(value)) continue; // collections (.ttc) are not read
            const family = name.replace(/\s*\((TrueType|OpenType)\)\s*$/i, "").trim();
            if (family === "" || family.includes("&") || STYLE.test(family)) continue;
            const file = path.isAbsolute(value) ? value : path.join(dir, value);
            if (!families.has(family) && fs.existsSync(file)) families.set(family, file);
        }
        return families;
    };
    ipcMain.on("progress:set", (event, value) => {
        const win = BrowserWindow.fromWebContents(event.sender);
        const v = Number(value);
        if (win && !win.isDestroyed() && Number.isFinite(v)) win.setProgressBar(v < 0 ? -1 : Math.min(1, v));
    });
    ipcMain.handle("fonts:list", async (event) => {
        if (!fromApp(event)) return [];
        return [...(await load()).keys()].sort((a, b) => a.localeCompare(b)).map((family) => ({ family }));
    });
    ipcMain.handle("fonts:read", async (event, family) => {
        if (!fromApp(event) || typeof family !== "string") return undefined;
        const file = (await load()).get(family);
        if (file === undefined) return undefined;
        const bytes = await fs.promises.readFile(file);
        return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
    });
}

function createWindow() {
    const win = new BrowserWindow({
        width: 1440,
        height: 900,
        minWidth: 960,
        minHeight: 600,
        title: "Kern3D",
        icon: path.join(__dirname, "icon.png"),
        backgroundColor: "#1F2429",
        autoHideMenuBar: true,
        show: false,
        webPreferences: {
            contextIsolation: true,
            sandbox: true,
            nodeIntegration: false,
            preload: path.join(__dirname, "preload.cjs"),
        },
    });
    win.once("ready-to-show", () => win.show());
    win.webContents.setWindowOpenHandler(({ url }) => {
        if (isInternal(url)) return { action: "allow" };
        openExternally(url);
        return { action: "deny" };
    });
    win.webContents.on("will-navigate", (event, url) => {
        if (isInternal(url)) return;
        event.preventDefault();
        openExternally(url);
    });
    confirmCloseWithOpenDocument(win);
    enableWebSerial(win);
    win.loadURL(`${ORIGIN}/index.html`);
    return win;
}

/** Appends a line to updater.log in the profile folder. */
function updaterLog() {
    const fs = require("node:fs");
    const file = path.join(app.getPath("userData"), "updater.log");
    return (line) => {
        try {
            fs.appendFileSync(file, `${new Date().toISOString()} ${line}\n`);
        } catch {}
    };
}

/** True when version a (x.y.z) is newer than b. */
function isNewerVersion(a, b) {
    const parts = (v) =>
        String(v)
            .split(/[-+]/)[0]
            .split(".")
            .map((n) => Number.parseInt(n, 10) || 0);
    const [x, y] = [parts(a), parts(b)];
    for (let i = 0; i < Math.max(x.length, y.length); i++) {
        if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) > (y[i] ?? 0);
    }
    return false;
}

/**
 * Builds that cannot replace themselves (deb/rpm, zip, tar.gz, the unsigned macOS app) only
 * say that a new version is out and open the download page; asked once per version per run.
 */
function setupUpdateNotice(win, kind) {
    const log = updaterLog();
    let announced;
    const check = async () => {
        try {
            const response = await net.fetch(LATEST_FEED_URL, { cache: "no-store" });
            if (!response.ok) return log(`notice (${kind}): feed answered ${response.status}`);
            const latest = /^version:\s*['"]?([^'"\s]+)/m.exec(await response.text())?.[1];
            if (!latest || latest === announced || !isNewerVersion(latest, app.getVersion())) return;
            announced = latest;
            log(`notice (${kind}): ${latest} available`);
            if (win.isDestroyed()) return;
            const { response: choice } = await dialog.showMessageBox(win, {
                type: "info",
                buttons: ["Скачать", "Позже"],
                defaultId: 0,
                cancelId: 1,
                title: "Обновление Kern3D",
                message: `Вышла новая версия Kern3D ${latest}.`,
                detail:
                    "Эта сборка не обновляется сама. Скачайте новую версию на странице релизов и " +
                    "установите её вместо текущей — проекты в программе сохранятся.",
            });
            if (choice === 0) shell.openExternal(RELEASES_URL);
        } catch (error) {
            log(`notice (${kind}): ${error?.message ?? error}`);
        }
    };
    check();
    setInterval(check, UPDATE_CHECK_INTERVAL_MS);
}

function setupUpdates(win) {
    if (!app.isPackaged) return;
    const kind = packageKind();
    if (kind !== "nsis" && kind !== "appimage") {
        setupUpdateNotice(win, kind);
        return;
    }
    const { autoUpdater } = require("electron-updater");
    // the Windows arm64 installer has its own feed (latest-arm64.yml); x64 keeps latest.yml
    if (process.platform === "win32" && process.arch === "arm64") {
        autoUpdater.channel = "latest-arm64";
        autoUpdater.allowDowngrade = false;
    }
    autoUpdater.autoDownload = true;
    autoUpdater.autoInstallOnAppQuit = true;
    const log = updaterLog();
    const setProgress = (value) => {
        if (!win.isDestroyed()) win.setProgressBar(value);
    };
    autoUpdater.on("update-available", (info) => log(`available ${info.version}, downloading`));
    autoUpdater.on("download-progress", (p) => setProgress(Math.max(0.01, (p.percent ?? 0) / 100)));
    autoUpdater.on("update-downloaded", async (info) => {
        setProgress(-1);
        log(`downloaded ${info.version}`);
        const { response } = await dialog.showMessageBox(win, {
            type: "info",
            buttons: ["Перезапустить сейчас", "Позже"],
            defaultId: 0,
            cancelId: 1,
            title: "Обновление Kern3D",
            message: `Загружена новая версия Kern3D ${info.version}.`,
            detail:
                "Сохраните проект и перезапустите программу, чтобы установить обновление. " +
                "Если выбрать «Позже», оно установится при следующем закрытии Kern3D.",
        });
        if (response === 0) autoUpdater.quitAndInstall();
    });
    autoUpdater.on("error", (error) => {
        setProgress(-1);
        log(`error ${error?.message ?? error}`);
        console.error("[updater]", error?.message ?? error);
    });
    const check = () => autoUpdater.checkForUpdates().catch(() => {});
    check();
    setInterval(check, UPDATE_CHECK_INTERVAL_MS);
}

if (!app.requestSingleInstanceLock()) {
    app.quit();
} else {
    let mainWindow;
    app.on("second-instance", () => {
        if (!mainWindow) return;
        if (mainWindow.isMinimized()) mainWindow.restore();
        mainWindow.focus();
    });
    app.whenReady().then(() => {
        // macOS keeps its menu bar: without the Edit menu Cmd+C / Cmd+V do not reach text fields
        Menu.setApplicationMenu(
            process.platform === "darwin"
                ? Menu.buildFromTemplate([{ role: "appMenu" }, { role: "editMenu" }, { role: "windowMenu" }])
                : null,
        );
        serveBundledApp();
        enableUsbDriverSwitch();
        enableSystemFonts();
        enableStation();
        mainWindow = createWindow();
        setupUpdates(mainWindow);
    });
    app.on("window-all-closed", () => app.quit());
}
