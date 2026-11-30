// Part of the Chili3d Project, under the AGPL-3.0 License.
// See LICENSE file in the project root for full license information.

import { type DimensionFieldModel, I18n } from "@chili3d/core";
import { svg } from "@chili3d/element";
import style from "./dimensionFields.module.css";

/** One field on the canvas: the mark, the box, and the lock that shows the number is the user's. */
interface FieldBox {
    readonly root: HTMLElement;
    readonly box: HTMLInputElement;
}

/**
 * The dimension fields of the point step being picked, drawn over the viewport next to the
 * edges they measure. What they hold and which one takes the keys is the model's
 * (`DimensionFieldModel`); this only shows it and hands every key and tap back to it.
 *
 * A key typed into a box never reaches the viewport's own handler — each one is stopped here,
 * and the ones that mean something to the fields (Tab, Enter, Escape, the comma that moves on
 * to the next field) are claimed with `preventDefault` before the browser acts on them.
 */
export class DimensionFieldsLayer extends HTMLElement {
    private model?: DimensionFieldModel;
    private boxes: FieldBox[] = [];
    private unsubscribe?: () => void;
    private focusSerial = -1;
    /** Where the keys were before a field took them, so Escape can give them back. */
    private lastFocus: HTMLElement | null = null;

    constructor() {
        super();
        this.className = style.layer;
    }

    show(model: DimensionFieldModel): void {
        this.clear();
        this.model = model;
        this.focusSerial = model.focusSerial;
        this.boxes = model.states.map((state, index) => this.createBox(state.field.label, index));
        this.append(...this.boxes.map((field) => field.root));
        this.unsubscribe = model.onChange(this.sync);
        this.sync();
    }

    clear(): void {
        this.unsubscribe?.();
        this.unsubscribe = undefined;
        const hadFocus = this.boxes.some((field) => field.box === document.activeElement);
        this.replaceChildren();
        this.boxes = [];
        this.model = undefined;
        if (hadFocus) this.giveBackFocus();
    }

    private createBox(label: string, index: number): FieldBox {
        const box = document.createElement("input");
        box.className = style.box;
        box.inputMode = "decimal";
        box.autocomplete = "off";
        box.spellcheck = false;
        box.addEventListener("keydown", (e) => this.handleKey(e, index));
        box.addEventListener("input", () => this.model?.setText(index, box.value));
        // a tap (or a click) on a field opens it for typing, over whatever the pointer reads
        box.addEventListener("focus", () => {
            if (this.model !== undefined && this.model.active !== index) this.model.focus(index);
        });
        const root = document.createElement("div");
        root.className = style.field;
        // the viewport must not read a press on a field as a pick, nor blur the box it opens
        root.addEventListener("pointerdown", (e) => {
            e.stopPropagation();
            this.takeFocusFrom();
        });
        root.addEventListener("pointerup", (e) => e.stopPropagation());
        const mark = document.createElement("span");
        mark.className = style.label;
        mark.textContent = label;
        const lock = svg({ icon: "icon-lock", className: style.lock });
        root.append(...(label ? [mark] : []), box, lock);
        return { root, box };
    }

    private handleKey(e: KeyboardEvent, index: number): void {
        e.stopPropagation();
        const model = this.model;
        if (model === undefined) return;
        if (e.key === "Tab") {
            e.preventDefault();
            model.next(e.shiftKey);
        } else if (e.key === "Enter") {
            e.preventDefault();
            model.commit();
        } else if (e.key === "Escape") {
            e.preventDefault();
            model.escape();
        } else if (e.key === ",") {
            // the old box took «width,height»: here the comma is the step to the next field
            e.preventDefault();
            if (index === model.active || model.active < 0) model.next();
        }
    }

    private readonly sync = (): void => {
        const model = this.model;
        if (model === undefined) return;
        model.states.forEach((state, index) => {
            const field = this.boxes[index];
            if (field === undefined) return;
            if (field.box.value !== state.text) field.box.value = state.text;
            field.box.size = Math.max(4, state.text.length + 1);
            field.root.classList.toggle(style.locked, state.locked);
            field.root.classList.toggle(style.active, model.active === index);
            const error = model.error?.index === index ? model.error.message : undefined;
            field.root.classList.toggle(style.error, error !== undefined);
            field.root.title = error === undefined ? "" : I18n.translate(error);
            if (state.screen === undefined) {
                field.root.style.display = "none";
            } else {
                field.root.style.display = "";
                field.root.style.left = `${state.screen.x}px`;
                field.root.style.top = `${state.screen.y}px`;
                // centred on the point, then half its own size further out along the side, so
                // its near edge rather than its middle is what stands off the shape
                const side = state.screenSide ?? { x: 0, y: 0 };
                field.root.style.transform = `translate(${-50 + 50 * side.x}%, ${-50 + 50 * side.y}%)`;
            }
        });
        if (model.focusSerial !== this.focusSerial) {
            this.focusSerial = model.focusSerial;
            this.followFocus(model);
        }
    };

    /**
     * Moves the keyboard focus where the model says the keys go — at once, in the same task as
     * the key that asked for it, so the digit after it lands in the box (a browser does not
     * hold keys back for a focus that is only coming).
     */
    private followFocus(model: DimensionFieldModel): void {
        const field = this.boxes[model.active];
        if (field === undefined) {
            if (this.boxes.some((x) => x.box === document.activeElement)) this.giveBackFocus();
            return;
        }
        this.takeFocusFrom();
        field.root.style.display = "";
        field.box.focus();
        if (model.selectOnFocus) {
            field.box.select();
        } else {
            const end = field.box.value.length;
            field.box.setSelectionRange(end, end);
        }
    }

    /** Remembers where the keys were, unless they are already in one of the fields. */
    private takeFocusFrom(): void {
        const active = document.activeElement as HTMLElement | null;
        if (this.boxes.some((field) => field.box === active)) return;
        this.lastFocus = active;
    }

    private giveBackFocus(): void {
        const active = document.activeElement as HTMLElement | null;
        active?.blur();
        this.lastFocus?.focus?.();
        this.lastFocus = null;
    }
}

customElements.define("chili-dimension-fields", DimensionFieldsLayer);
