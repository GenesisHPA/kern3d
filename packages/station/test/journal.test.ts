// Part of the Chili3d Project, under the AGPL-3.0 License.
// See LICENSE file in the project root for full license information.

import { controllerMessage } from "../src/journal";
import { StationMachine } from "../src/stationMachine";

describe("journal", () => {
    test("FluidNC's ERR / WARN messages become journal lines, the rest does not", () => {
        expect(controllerMessage("[MSG:ERR: OLED is not responding]")).toEqual({
            level: "error",
            text: "FluidNC: OLED is not responding",
        });
        expect(controllerMessage("[MSG:WARN: Active limit switch on X axis motor 0]")).toEqual({
            level: "warn",
            text: "FluidNC: Active limit switch on X axis motor 0",
        });
        expect(controllerMessage("[MSG:INFO: Axis count 4]")).toBeUndefined();
        expect(controllerMessage("ok")).toBeUndefined();
    });

    test("the machine reports the link, controller messages, alarms and errors", async () => {
        let feed: (text: string) => void = () => {};
        const machine = new StationMachine(async (onData) => {
            feed = onData;
            return { write: async () => {}, close: async () => {} };
        });
        const log: string[] = [];
        machine.onLog((level, text) => log.push(`${level}: ${text}`));
        await machine.connect();
        feed("[MSG:ERR: Configuration is invalid]\r\n");
        feed("Grbl 3.8 [FluidNC v3.8.3 (wifi) '$' for help]\r\n");
        feed("ALARM:1\r\n");
        feed("error:20\r\n");
        feed("<Alarm|MPos:0.000,0.000,0.000|FS:0,0|Pn:F>\r\n");
        feed("<Alarm|MPos:0.000,0.000,0.000|FS:0,0|Pn:F>\r\n");
        await machine.disconnect();
        expect(log[0]).toBe("info: Контроллер подключён");
        expect(log).toContain("error: FluidNC: Configuration is invalid");
        expect(log.some((l) => l.startsWith("info: Контроллер перезапущен: Grbl 3.8"))).toBe(true);
        expect(log.some((l) => l.startsWith("error: Тревога 1: сработал концевик"))).toBe(true);
        expect(log.some((l) => l.startsWith("error: Ошибка:"))).toBe(true);
        expect(log.filter((l) => l.includes("Авария сервопривода")).length).toBe(1);
        expect(log.at(-1)).toBe("warn: Контроллер отключён");
    });

    test("a controller that sends no status for 5 s is closed, to be opened again", async () => {
        let clock = 0;
        let closed = 0;
        let feed: (text: string) => void = () => {};
        const machine = new StationMachine(
            async (onData) => {
                feed = onData;
                return { write: async () => {}, close: async () => void closed++ };
            },
            () => clock,
        );
        const log: string[] = [];
        machine.onLog((_, text) => log.push(text));
        await machine.connect();
        clock = 4000;
        feed("<Idle|MPos:0.000,0.000,0.000|FS:0,0>\r\n");
        clock = 8500;
        await new Promise((r) => setTimeout(r, 450));
        expect(closed).toBe(0);
        expect(machine.connected).toBe(true);
        clock = 9500;
        await new Promise((r) => setTimeout(r, 450));
        expect(closed).toBe(1);
        expect(machine.connected).toBe(false);
        expect(log).toContain("Контроллер не отвечает 5 с — переподключение");
    });
});
