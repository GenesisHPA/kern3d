// Part of the Chili3d Project, under the AGPL-3.0 License.
// See LICENSE file in the project root for full license information.

import type { I18nKeys } from "../i18n";
import type { XYZ } from "../math";
import { type DimensionMeasurement, measurementText } from "../model/dimensionText";
import { parseNumberWithUnit } from "../parameters/unitSuffix";

/** One size a step is about to state — a rectangle's width, a line's angle, a polygon's side count. */
export interface DimensionField {
    /** The short mark before the number («Ø», «R», «∠»…); empty for none. Not a sentence, so not localized. */
    readonly label: string;
    /** How the live value is written into the field (places, sign). `count` is a whole number. */
    readonly measurement: DimensionMeasurement | "count";
}

/** A field's live value for a pointer position, and the world point the field sits next to. */
export interface DimensionFieldReading {
    readonly value: number;
    readonly anchor: XYZ;
    /** Which way, in the world, is away from the shape: the field is drawn a little off the anchor that way. */
    readonly side?: XYZ;
}

/** How far (px) a field's near edge is drawn off its anchor, along its reading's `side`. */
export const DIMENSION_FIELD_OFFSET = 6;

/**
 * The on-canvas dimension fields a point step offers, written by the command that knows what
 * its pick means: which sizes the shape has, how each reads off a pointer position, and where
 * the point goes once some of them are typed.
 */
export interface DimensionFieldsData {
    readonly fields: readonly DimensionField[];
    /** Every field's reading for the point the pick would go to now. */
    read(point: XYZ): DimensionFieldReading[];
    /**
     * Where the pick goes: the pointer's point (undefined before the pointer has been over the
     * view) with every typed value in `values` holding, the untyped ones (undefined) left to it.
     */
    apply(point: XYZ | undefined, values: readonly (number | undefined)[]): XYZ;
    /** The line under the readout saying what to type («Наберите ширину, Tab — высота…»). */
    readonly hint: I18nKeys;
}

/** What one field holds now: its text, whether the user typed it, and where it is drawn. */
export interface DimensionFieldState {
    readonly field: DimensionField;
    text: string;
    /** Typed by the user: the pointer no longer moves it, and the pick holds it. */
    locked: boolean;
    /** The anchor in the view's own pixels; undefined until the step has a point to read. */
    screen?: { x: number; y: number };
    /**
     * Which way on screen is away from the shape (unit length), when the reading says: the
     * field stands on that side of `screen` rather than centred on it, so it never covers the edge.
     */
    screenSide?: { x: number; y: number };
}

/** The keys that start typing a value: the ones the single box opens on, too. */
export const DIMENSION_FIELD_START_KEYS = ["#", "-", "0", "1", "2", "3", "4", "5", "6", "7", "8", "9"];

/** A field's typed text read as a number (a unit suffix converted: `1in` → 25.4), or NaN for text that is none. */
export function parseFieldText(text: string): number {
    const trimmed = text.trim().replace(/^#/, "");
    return trimmed === "" ? Number.NaN : parseNumberWithUnit(trimmed);
}

/** The live value as the field shows it: the measurement's own places, without the affixes. */
export function fieldText(field: DimensionField, value: number): string {
    if (field.measurement === "count") return String(Math.round(value));
    return measurementText(field.measurement, value).value;
}

/** The reading's anchor on screen, moved off the shape along its side, and that side on screen. */
function offScreenAnchor(
    reading: DimensionFieldReading,
    toScreen: (point: XYZ) => { x: number; y: number },
): { at: { x: number; y: number }; side?: { x: number; y: number } } {
    const at = toScreen(reading.anchor);
    if (reading.side === undefined) return { at };
    const toward = toScreen(reading.anchor.add(reading.side));
    const dx = toward.x - at.x;
    const dy = toward.y - at.y;
    const length = Math.hypot(dx, dy);
    if (!(length > 1e-6)) return { at };
    const side = { x: dx / length, y: dy / length };
    return {
        at: { x: at.x + side.x * DIMENSION_FIELD_OFFSET, y: at.y + side.y * DIMENSION_FIELD_OFFSET },
        side,
    };
}

type Listener = () => void;

/**
 * The state of a step's dimension fields, kept apart from both the handler that feeds it and
 * the DOM that shows it, so the rules — what locks, where Tab goes, what Enter takes — hold
 * the same wherever the keys came from.
 *
 * A field is LOCKED once the user has typed into it, and unlocked again when its text is
 * emptied (or by Escape): a locked field is the user's number and the pointer no longer
 * rewrites it, an unlocked one is a readout of where the pointer is.
 */
export class DimensionFieldModel {
    readonly states: DimensionFieldState[];
    /** The field taking the keys, or -1 while none is (the fields are readouts then). */
    private _active = -1;
    /** Set whenever the field the keys go to moves, so the view can follow with the focus. */
    private _focusSerial = 0;
    private _selectOnFocus = true;
    private _error?: { index: number; message: I18nKeys };
    private readonly listeners = new Set<Listener>();
    /** The point last read, and how to place it: Escape puts the readouts back from it at once. */
    private lastRead?: { point: XYZ; toScreen: (point: XYZ) => { x: number; y: number } };

    constructor(
        readonly data: DimensionFieldsData,
        private readonly callbacks: {
            /** A typed value changed: the preview must follow it. */
            onValuesChanged?: () => void;
            /** Enter in a field: build with these values. */
            onCommit?: (values: (number | undefined)[]) => void;
        } = {},
    ) {
        this.states = data.fields.map((field) => ({ field, text: "", locked: false }));
    }

    get active(): number {
        return this._active;
    }

    get focusSerial(): number {
        return this._focusSerial;
    }

    /** Whether the field taking the keys takes its text as a whole (Tab, a tap) or continues it (the first digit). */
    get selectOnFocus(): boolean {
        return this._selectOnFocus;
    }

    get error(): { index: number; message: I18nKeys } | undefined {
        return this._error;
    }

    /** Whether anything has been typed or a field holds the keys — what Escape takes back first. */
    get isTyping(): boolean {
        return this._active >= 0 || this.states.some((state) => state.locked);
    }

    onChange(listener: Listener): () => void {
        this.listeners.add(listener);
        return () => this.listeners.delete(listener);
    }

    /** The typed values by field, undefined where the field is a readout (or holds no number). */
    values(): (number | undefined)[] {
        return this.states.map((state) => {
            if (!state.locked) return undefined;
            const value = parseFieldText(state.text);
            return Number.isFinite(value) ? value : undefined;
        });
    }

    /** Refreshes the readouts from the pick's point, and every field's place on screen. */
    update(point: XYZ, toScreen: (point: XYZ) => { x: number; y: number }): void {
        this.lastRead = { point, toScreen };
        this.data.read(point).forEach((reading, index) => {
            const state = this.states[index];
            if (state === undefined) return;
            if (!state.locked) state.text = fieldText(state.field, reading.value);
            const placed = offScreenAnchor(reading, toScreen);
            state.screen = placed.at;
            state.screenSide = placed.side;
        });
        this.emit();
    }

    /** The first key typed in the view: it starts the first field's number, and that field takes the keys. */
    typeFirst(key: string): void {
        this.setText(0, key);
        this.focus(0, false);
    }

    /** The field the user tapped or tabbed to takes the keys. */
    focus(index: number, select = true): void {
        if (index < 0 || index >= this.states.length) return;
        this._active = index;
        this._selectOnFocus = select;
        this._focusSerial++;
        this.emit();
    }

    /** Tab / Shift+Tab: round the fields, past the last back to the first. */
    next(back = false): void {
        const count = this.states.length;
        if (count === 0) return;
        const from = this._active < 0 ? (back ? 0 : -1) : this._active;
        this.focus((from + (back ? count - 1 : 1)) % count);
    }

    /** What the user wrote in a field: any text locks it, an emptied one goes back to the pointer. */
    setText(index: number, text: string): void {
        const state = this.states[index];
        if (state === undefined) return;
        state.text = text;
        state.locked = text.trim() !== "";
        if (this._error?.index === index) this._error = undefined;
        this.callbacks.onValuesChanged?.();
        this.emit();
    }

    /**
     * Escape: takes back the typing — every field to the pointer again, none holding the keys.
     * False when there was nothing to take back, which leaves the key to cancel the tool.
     */
    escape(): boolean {
        if (!this.isTyping) return false;
        for (const state of this.states) state.locked = false;
        this._active = -1;
        this._error = undefined;
        this._focusSerial++;
        if (this.lastRead !== undefined) this.update(this.lastRead.point, this.lastRead.toScreen);
        this.callbacks.onValuesChanged?.();
        this.emit();
        return true;
    }

    /** Enter: the typed values build the shape, unless one of them is no number (that field says so). */
    commit(): boolean {
        const bad = this.states.findIndex(
            (state) => state.locked && !Number.isFinite(parseFieldText(state.text)),
        );
        if (bad >= 0) {
            this._error = { index: bad, message: "error.input.invalidNumber" };
            this.emit();
            return false;
        }
        this.callbacks.onCommit?.(this.values());
        return true;
    }

    private emit(): void {
        for (const listener of [...this.listeners]) listener();
    }
}
