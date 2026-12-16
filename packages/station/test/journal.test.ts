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
        await machine.disconnect();
        expect(log[0]).toBe("info: Контроллер подключён");
        expect(log).toContain("error: FluidNC: Configuration is invalid");
        expect(log.some((l) => l.startsWith("info: Контроллер перезапущен: Grbl 3.8"))).toBe(true);
        expect(log.some((l) => l.startsWith("error: Тревога 1: сработал концевик"))).toBe(true);
        expect(log.some((l) => l.startsWith("error: Ошибка:"))).toBe(true);
        expect(log.at(-1)).toBe("warn: Контроллер отключён");
    });
});
