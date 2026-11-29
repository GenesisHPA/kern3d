// Part of the Kern3D project (based on Chili3D), under the AGPL-3.0 License.
// See LICENSE file in the project root for full license information.

import { errorText, I18n, type I18nKeys, type IProgress, PubSub, TaskCancelled } from "@chili3d/core";
import { button, div, span } from "@chili3d/element";
import style from "./progressDialog.module.css";

/** The desktop app's taskbar bar (Electron `win.setProgressBar`); absent in the browser. */
function taskbar(value: number) {
    const api = (globalThis as { kern3dDesktop?: { setProgress?: (v: number) => void } }).kern3dDesktop;
    try {
        api?.setProgress?.(value);
    } catch {}
}

/** Longest the task may run without giving the browser a frame, ms. */
const YIELD_EVERY = 100;

/**
 * Resolves once the browser has drawn a frame: the next animation frame, then a task after it (the
 * paint happens between the two). A timer alone does not promise a paint — a window shown right
 * before a long synchronous step could stay unpainted through it. A hidden window gets no frames:
 * then the timer.
 */
export function nextFrame(fallbackMs = 100): Promise<void> {
    return new Promise((resolve) => {
        let done = false;
        const finish = () => {
            if (done) return;
            done = true;
            resolve();
        };
        const timer = setTimeout(finish, fallbackMs);
        if (typeof requestAnimationFrame === "function") {
            requestAnimationFrame(() =>
                setTimeout(() => {
                    clearTimeout(timer);
                    finish();
                }, 0),
            );
        }
    });
}

function clock(ms: number) {
    const s = Math.floor(ms / 1000);
    return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

/**
 * A long task under a modal window: title, stage, a bar with the percent, elapsed time and
 * «Отмена». The same bar on the taskbar icon in the desktop app. A cancelled task (it throws
 * `TaskCancelled`) closes quietly with a toast; any other error goes to the error toast.
 */
export async function showProgress(task: (progress: IProgress) => Promise<void>, title: I18nKeys) {
    const started = Date.now();
    let fraction = 0;
    let cancelled = false;
    let lastYield = Date.now();

    const bar = div({ className: style.fill });
    const percent = span({ className: style.percent, textContent: "0 %" });
    // the window is up before the task's first stage — say it is working, not blank
    const stage = span({ className: style.stage, textContent: I18n.translate("progress.preparing") });
    const elapsed = span({ className: style.elapsed, textContent: "0:00" });
    const cancel = button({
        className: style.cancel,
        textContent: I18n.translate("common.cancel"),
        onclick: () => {
            cancelled = true;
            cancel.disabled = true;
            cancel.textContent = I18n.translate("progress.cancelling");
        },
    });
    const dialog = document.createElement("dialog");
    dialog.className = style.dialog;
    dialog.appendChild(
        div(
            { className: style.container },
            span({ className: style.title, textContent: I18n.translate(title) }),
            stage,
            div({ className: style.track }, bar),
            div({ className: style.row }, percent, elapsed, cancel),
        ),
    );
    // Esc would close the modal and leave the task running unseen: Esc means «Отмена»
    dialog.addEventListener("cancel", (e) => {
        e.preventDefault();
        cancel.click();
    });
    document.body.appendChild(dialog);
    try {
        dialog.showModal();
    } catch {}
    const timer = setInterval(() => {
        elapsed.textContent = clock(Date.now() - started);
    }, 500);

    const progress: IProgress = {
        async report(value, key, ...stageArgs) {
            const next = Math.min(1, Math.max(fraction, value));
            if (next !== fraction) {
                fraction = next;
                bar.style.width = `${(fraction * 100).toFixed(1)}%`;
                percent.textContent = `${Math.floor(fraction * 100)} %`;
                taskbar(Math.max(0.01, fraction));
            }
            if (key !== undefined) stage.textContent = I18n.translate(key, ...stageArgs);
            // a frame for the window (and the «Отмена» click) at most every YIELD_EVERY ms
            if (Date.now() - lastYield >= YIELD_EVERY) {
                await nextFrame();
                lastYield = Date.now();
            }
        },
        get cancelled() {
            return cancelled;
        },
        throwIfCancelled() {
            if (cancelled) throw new TaskCancelled();
        },
    };

    taskbar(0.01);
    // the window painted («Подготовка…») before the task's first long synchronous step
    await nextFrame();
    lastYield = Date.now();
    try {
        await task(progress);
    } catch (error) {
        if (error instanceof TaskCancelled) PubSub.default.pub("showToast", "progress.cancelled");
        else PubSub.default.pub("displayError", errorText(error));
    } finally {
        clearInterval(timer);
        taskbar(-1);
        dialog.remove();
    }
}
