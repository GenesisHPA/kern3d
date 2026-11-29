// Part of the Chili3d Project, under the AGPL-3.0 License.
// See LICENSE file in the project root for full license information.

import { I18n, type I18nKeys } from "@chili3d/core";
import { label } from "@chili3d/element";
import style from "./toast.module.css";

export class Toast {
    private static _lastToast: [number, HTMLElement] | undefined;

    static readonly info = (message: I18nKeys, ...args: any[]) => {
        Toast.display(style.info, I18n.translate(message, ...args));
    };

    static readonly error = (message: string) => {
        Toast.display(style.error, message);
    };

    static readonly warn = (message: string) => {
        Toast.display(style.warning, message);
    };

    /**
     * Two seconds read a short notice, not a sentence saying what failed and what to do (a
     * document opened with errors, a kernel crash): longer messages stay up longer, to a cap.
     */
    static duration(message: string): number {
        return Math.min(12_000, Math.max(2000, message.length * 55));
    }

    private static display(type: string, message: string) {
        if (Toast._lastToast) {
            clearTimeout(Toast._lastToast[0]);
            Toast._lastToast[1].remove();
        }

        const toast = label({ className: `${style.toast} ${type}`, textContent: message });
        document.body.appendChild(toast);
        Toast._lastToast = [
            window.setTimeout(() => {
                toast.remove();
                Toast._lastToast = undefined;
            }, Toast.duration(message)),
            toast,
        ];
    }
}
