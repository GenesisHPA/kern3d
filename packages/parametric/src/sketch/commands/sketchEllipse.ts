// Part of the Chili3d Project, under the AGPL-3.0 License.
// See LICENSE file in the project root for full license information.

import {
    command,
    Dimensions,
    I18n,
    type IStep,
    Precision,
    PubSub,
    type ShapeMeshData,
    type XYZ,
} from "@chili3d/core";
import type { TentativeEntity } from "../autoConstraints";
import { sampleEntity } from "../curveEval";
import { ConstraintKind, type SketchConstraintData, toUV } from "../sketchModel";
import { centerRef } from "../solverEntities";
import { ellipseMinorFields, polarFields } from "./sketchDimensionFields";
import { SketchMultistepCommand } from "./sketchMultistepCommand";
import { type SketchPointSnapData, SketchPointStep } from "./sketchPointStep";

/**
 * Ellipse params [c, m, n] in sketch uv. The minor-axis point is the probe's
 * projection onto the major axis's perpendicular — the third click sets the minor
 * radius alone, so the committed ellipse satisfies the structural Perpendicular
 * exactly and the first solve does not move it.
 */
export function ellipseParams(
    center: [number, number],
    major: [number, number],
    minorProbe: [number, number],
): [number, number, number, number, number, number] | undefined {
    const [cx, cy] = center;
    const ux = major[0] - cx;
    const uy = major[1] - cy;
    const majorLength = Math.hypot(ux, uy);
    if (majorLength < Precision.Distance) return undefined;
    const perp: [number, number] = [-uy / majorLength, ux / majorLength];
    const minorLength = (minorProbe[0] - cx) * perp[0] + (minorProbe[1] - cy) * perp[1];
    if (Math.abs(minorLength) < Precision.Distance) return undefined;
    return [cx, cy, major[0], major[1], cx + perp[0] * minorLength, cy + perp[1] * minorLength];
}

/** The ellipse the probe would complete, or undefined while its minor axis is still zero. */
function tentativeEllipse(
    center: [number, number],
    major: [number, number],
    minorProbe: [number, number],
): TentativeEntity | undefined {
    const params = ellipseParams(center, major, minorProbe);
    return params === undefined ? undefined : { type: "ellipse", params };
}

/** Center → major-axis point → minor-axis point (the minor axis is always perpendicular). */
@command({ key: "sketch.ellipse", icon: "icon-ellipse" })
export class SketchEllipseCommand extends SketchMultistepCommand {
    getSteps(): IStep[] {
        return [
            new SketchPointStep("prompt.pickEllipseCenter"),
            new SketchPointStep("prompt.pickEllipseMajor", this.getMajorData),
            new SketchPointStep("prompt.pickEllipseMinor", this.getMinorData),
        ];
    }

    protected executeMainTask(): void {
        const params = ellipseParams(this.uvOf(0), this.uvOf(1), this.uvOf(2));
        if (params === undefined) {
            PubSub.default.pub(
                "displayValidation",
                I18n.translate("error.sketch.ellipseAxisPointTooCloseCenter"),
            );
            return;
        }
        this.commitNewEntity(this.editor.solver.addEllipse(...params));
    }

    /** A typed minor radius is the distance from the centre to the minor-axis point, as the major one's is. */
    protected override typedDimensions(entityId: number): Omit<SketchConstraintData, "id">[] {
        const minor = this.typedFields(2)?.[0];
        return [
            ...super.typedDimensions(entityId),
            ...(minor === undefined
                ? []
                : [
                      {
                          kind: ConstraintKind.P2PDistance,
                          refs: [centerRef(entityId), { entityId, pointIndex: 2 }],
                      },
                  ]),
        ];
    }

    /** The centre and the major-axis point are the user's picks; the minor one is projected. */
    protected override autoConstraintPoints(): readonly number[] {
        return [0, 1];
    }

    private readonly getMajorData = (): SketchPointSnapData => ({
        refPoint: () => this.stepDatas[0].point!,
        dimension: Dimensions.D1,
        preview: this.majorPreview,
        dimensionFields: polarFields(this.editor.node.plane, () => this.stepDatas[0].point!, {
            label: "R",
            angle: true,
            hint: "prompt.fields.ellipseMajor",
        }),
    });

    private readonly majorPreview = (point: XYZ | undefined): ShapeMeshData[] => {
        const center = this.stepDatas[0].point!;
        if (point === undefined) {
            return [this.meshPoint(center)];
        }
        return [this.meshPoint(center), this.meshLine(center, point)];
    };

    private readonly getMinorData = (): SketchPointSnapData => ({
        refPoint: () => this.stepDatas[0].point!,
        preview: this.minorPreview,
        dimensionFields: ellipseMinorFields(
            this.editor.node.plane,
            () => this.stepDatas[0].point!,
            () => this.stepDatas[1].point!,
        ),
        tentative: (probe) => tentativeEllipse(this.uvOf(0), this.uvOf(1), probe),
    });

    private readonly minorPreview = (point: XYZ | undefined): ShapeMeshData[] => {
        const plane = this.editor.node.plane;
        const center = this.stepDatas[0].point!;
        const major = this.stepDatas[1].point!;
        const meshes = [this.meshPoint(center), this.meshLine(center, major)];
        if (point === undefined) {
            return meshes;
        }
        const params = ellipseParams(this.uvOf(0), this.uvOf(1), toUV(plane, point));
        if (params !== undefined) {
            meshes.push(this.meshCurvePolyline(sampleEntity({ type: "ellipse", params })));
        }
        return meshes;
    };
}
