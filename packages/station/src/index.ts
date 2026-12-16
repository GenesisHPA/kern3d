// Part of the Chili3d Project, under the AGPL-3.0 License.
// See LICENSE file in the project root for full license information.

import { GamepadJog } from "@chili3d/app/src/cam/camNet";
import { loadProbeSettings } from "@chili3d/app/src/cam/camProbe";
import { WebSerialConnection } from "@chili3d/app/src/laser/webSerial";
import { demoBt, serverBt } from "./btPanel";
import { DemoGrbl, demoProgram } from "./demoGrbl";
import { dragScroll } from "./dragScroll";
import { demoFiles, FilePicker, serverFiles } from "./filePicker";
import { JobStore } from "./jobStore";
import { demoJournal, Journal, serverJournal } from "./journal";
import { padCapture, padEnabled, padMap } from "./padMap";
import { rotary } from "./rotary";
import { useServerPads } from "./serverPads";
import { demoDisplay, serverDisplay } from "./settings";
import { type Connect, StationMachine } from "./stationMachine";
import { StationUi } from "./stationUi";
import { loadSpindle } from "./travelPanel";
import { demoWifi, serverWifi } from "./wifiPanel";

/**
 * «Kern3D Станок»: the machine station's page (station.html). Only the machine — no modeller,
 * no OCCT kernel — so it starts in a moment on the PC by the mill. The controller is opened by
 * USB (Web Serial): a port granted once is reopened by itself at start and when the cable
 * comes back.
 */
const BAUD = 115200;
let ask = false;

/** `station.html?demo`: a pretend controller and a sample job, to try the screen without a machine. */
const demo = new URLSearchParams(location.search).has("demo");

const connect: Connect = async (onData, onClose) => {
    if (demo) return new DemoGrbl(onData, onClose);
    const again = await WebSerialConnection.reopen(BAUD, onData, onClose).catch(() => undefined);
    if (again) return again;
    if (!ask) return undefined;
    return WebSerialConnection.request(BAUD, onData, onClose).catch(() => undefined);
};

// joysticks the browser leaves out, read by the station server from Linux
if (!demo) useServerPads();

const machine = new StationMachine(connect);
// the journal (⚙ → Журнал): the controller's alarms, errors and messages, link, jobs
const journal = new Journal(demo ? demoJournal() : serverJournal());
void journal.load();
machine.onLog((level, text) => journal.add(level, text));
const jobs = new JobStore(machine);

// the length sensor settings, and the reference tool and offset, kept in this browser
machine.probe = loadProbeSettings();
loadSpindle(machine);
const TOOL_KEY = "kern3d.station.toolref";
try {
    const kept = JSON.parse(localStorage.getItem(TOOL_KEY) ?? "null") as {
        reference?: number;
        offset?: number;
        tool?: { tool: number; name?: string };
    } | null;
    if (typeof kept?.reference === "number") machine.reference = kept.reference;
    if (typeof kept?.offset === "number") machine.offset = kept.offset;
    if (typeof kept?.tool?.tool === "number") machine.tool = kept.tool;
} catch {}
let keptTool = "";
machine.onChange(() => {
    const now = JSON.stringify({ reference: machine.reference, offset: machine.offset, tool: machine.tool });
    if (now === keptTool) return;
    keptTool = now;
    localStorage.setItem(TOOL_KEY, now);
});

/** «+ Открыть G-code»: the station's own picker (the kiosk's system dialog lost the file on a double tap). */
let picker: FilePicker | undefined;
function openFile() {
    if (!picker) {
        const host = document.querySelector<HTMLElement>(".screen") ?? document.body;
        picker = new FilePicker(
            host,
            demo ? demoFiles() : serverFiles(),
            (name, text) => {
                jobs.add(name.replace(/\.[^.]+$/, ""), text, "file");
                ui.toast(`📥 ${name}`);
            },
            (text) => ui.toast(`⚠ ${text}`),
        );
        picker.onInfo = (text) => ui.toast(text);
    }
    picker.open();
}

const ui = new StationUi(
    machine,
    openFile,
    () => {
        ask = true;
        void machine.connect().finally(() => (ask = false));
    },
    demo ? demoWifi() : serverWifi(),
    demo ? demoDisplay() : serverDisplay(),
    demo ? demoBt() : serverBt(),
    journal,
);

dragScroll();

// a file dropped on the screen joins the queue
document.addEventListener("dragover", (e) => e.preventDefault());
document.addEventListener("drop", async (e) => {
    e.preventDefault();
    for (const file of e.dataTransfer?.files ?? []) {
        jobs.add(file.name.replace(/\.[^.]+$/, ""), await file.text(), "file");
        ui.toast(`📥 ${file.name}`);
    }
});

if (!demo) {
    jobs.onArrived = (name) => ui.toast(`📥 Новое задание из Kern3D: ${name}`);
    // jobs sent from Kern3D on the network land in the stored queue: picked up every few seconds
    void jobs
        .restore()
        .catch(() => {})
        .finally(() => setInterval(() => void jobs.sync().catch(() => {}), 3000));
}
if (demo) {
    machine.addJob("Демо: карман 80×50", demoProgram(), "file");
    setTimeout(() => {
        machine.addJob("Крышка корпуса (из Kern3D)", demoProgram(), "network");
        ui.toast("📥 Новое задание из Kern3D");
    }, 6000);
}

// reconnect by itself: at start and every few seconds while the controller is away
void machine.connect();
setInterval(() => {
    if (!machine.connected) void machine.connect();
}, 3000);

/**
 * Jogging with a gamepad (Bluetooth or USB): left stick X/Y, right stick (or ZL/ZR) Z, the
 * deflection sets the speed. The buttons are set in ⚙ → Джойстик (padMap.ts): stop, hold, start
 * (held a second, like «Старт» on screen), home, a step on X/Y/Z, the step finer/coarser, zeroing.
 */
const START_HOLD_MS = 1000;
const STOP_HOLD_MS = 1000;

/**
 * The gamepad's «Стоп»: a press is a pause (feed hold — the job carries on with «Старт», a jog is
 * cut short), so a knock on the button spoils nothing; held a second it is the full stop. The
 * screen's «Стоп» stays instant; the real emergency stop is the mushroom button on the machine.
 */
function padStop() {
    const s = machine.snapshot();
    if (s.jobState === "running") machine.pause();
    else machine.jogStop();
    setTimeout(() => {
        if (!firstPad()?.buttons[padMap().stop]?.pressed) {
            if (s.jobState === "running")
                ui.toast("⏸ Пауза — «Старт» продолжит, удержание «Стоп» 1 с — полный стоп");
            return;
        }
        machine.stop();
        ui.toast("■ Стоп");
    }, STOP_HOLD_MS);
}
const firstPad = () => [...(navigator.getGamepads?.() ?? [])].find((p) => p);
const gamepadJog = new GamepadJog(
    (line) => (padCapture.active || !padEnabled() ? false : machine.jogLine(line)),
    () => machine.jogStop(),
    () => 3000,
    () => padCapture.active || !padEnabled(),
    (button) => {
        if (padCapture.active || !padEnabled()) return;
        if (ui.askingChange) {
            // the «Сменить фрезу?» question: «Старт» — yes, «Стоп» or «Пауза» — no
            ui.answerChange(button === "start");
            return;
        }
        const change = machine.snapshot().change;
        if (change && (change.stage === "waiting" || change.stage === "zero")) {
            // in a tool change «Старт» is «Готово» / «Продолжить»; the rest wait
            if (button === "start") machine.changeDone();
            else if (button === "stop") padStop();
            return;
        }
        if (button === "stop") padStop();
        else if (button === "hold") machine.pause();
        else
            setTimeout(() => {
                if (firstPad()?.buttons[padMap().start]?.pressed && !machine.start())
                    ui.toast(`⚠ ${machine.whyNotStart() ?? "Нечего запускать или станок занят"}`);
            }, START_HOLD_MS);
    },
    {
        get stop() {
            return padMap().stop;
        },
        get hold() {
            return padMap().hold;
        },
        get start() {
            return padMap().start;
        },
    },
);

/** The other buttons: one step per press, the step chosen on the screen. */
let lastPressed: boolean[] = [];
setInterval(() => {
    const pad = firstPad();
    if (!pad) return;
    const pressed = pad.buttons.map((b) => b.pressed);
    const map = padMap();
    const edge = (i: number) => i >= 0 && pressed[i] && !lastPressed[i];
    lastPressed = pressed;
    if (padCapture.active || !padEnabled()) return;
    const step = ui.jogStep || 1; // continuous (0) is the sticks' job: a press steps 1 mm
    if (edge(map.yPlus)) machine.jog("Y", 1, step);
    if (edge(map.yMinus)) machine.jog("Y", -1, step);
    if (edge(map.xMinus)) machine.jog("X", -1, step);
    if (edge(map.xPlus)) machine.jog("X", 1, step);
    if (edge(map.zPlus)) machine.jog("Z", 1, step);
    if (edge(map.zMinus)) machine.jog("Z", -1, step);
    if (edge(map.home)) machine.home();
    if (edge(map.stepUp)) ui.shiftStep(1);
    if (edge(map.stepDown)) ui.shiftStep(-1);
    if (edge(map.zeroXY)) machine.zero(["X", "Y"]);
    if (edge(map.zeroZ)) machine.zero(["Z"]);
    if (rotary().installed) {
        const feed = Math.min(rotary().maxRate, 1800);
        if (edge(map.aPlus)) machine.jogA(1, step, feed);
        if (edge(map.aMinus)) machine.jogA(-1, step, feed);
    }
    if (edge(map.toolChange)) ui.askChange();
}, 50);

addEventListener("gamepadconnected", (e) => {
    gamepadJog.start();
    ui.toast(`🎮 ${e.gamepad.id.replace(/\s*\(.*\)\s*/, "")}`);
});
addEventListener("gamepaddisconnected", () => {
    if (!firstPad()) gamepadJog.stop();
});
