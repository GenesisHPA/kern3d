// Part of the Chili3d Project, under the AGPL-3.0 License.
// See LICENSE file in the project root for full license information.

import {
    type Act,
    Constants,
    History,
    I18n,
    type IApplication,
    type IDocument,
    Id,
    InternalClassName,
    type IPicker,
    type ISelection,
    type IVariableTable,
    type IVisual,
    Logger,
    ModelManager,
    Observable,
    ObservableCollection,
    PubSub,
    type Serialized,
    Serializer,
    SourceMeshes,
    VariableTable,
} from "@chili3d/core";
import { reportDocumentLoad } from "./documentLoadReport";
import { migrateDocument } from "./documentMigration";
import { Picker } from "./picker";
import { SelectionManager } from "./selectionManager";

export class Document extends Observable implements IDocument {
    readonly visual: IVisual;
    readonly history: History;
    readonly selection: ISelection;
    readonly picker: IPicker;
    readonly acts = new ObservableCollection<Act>();
    readonly modelManager: ModelManager;
    /** Document-wide parameters shared by every body and sketch. */
    readonly variables: IVariableTable;
    userData: Record<string, unknown> = {};

    static readonly version = __DOCUMENT_VERSION__;

    get name(): string {
        return this.getPrivateValue("name");
    }
    set name(name: string) {
        if (this.name === name) return;
        this.setProperty("name", name);
        if (this.modelManager.rootNode) this.modelManager.rootNode.name = name;
    }

    constructor(
        readonly application: IApplication,
        name: string,
        readonly id: string = Id.generate(),
    ) {
        super();
        this.setPrivateValue("name", name);
        this.modelManager = new ModelManager(this);
        this.history = new History();
        this.variables = new VariableTable(this);
        this.selection = new SelectionManager(this);
        this.picker = new Picker(this);
        this.visual = application.visualFactory.create(this);

        application.documents.add(this);
    }

    serialize(): Serialized {
        // the imported STL meshes the bodies refer to, each once (see `SourceMeshes`)
        const sourceMeshes = SourceMeshes.serialize(
            this,
            SourceMeshes.referencedKeys(this.modelManager.findNodesDeep()),
        );
        const serialized = {
            [InternalClassName]: "Document",
            version: __DOCUMENT_VERSION__,
            id: this.id,
            name: this.name,
            models: this.modelManager.serialize(),
            variables: this.variables.items,
            acts: this.acts.map((x) => Serializer.serializeObject(x)),
            userData: this.userData,
            ...(sourceMeshes === undefined ? {} : { sourceMeshes }),
        };
        return serialized;
    }

    override disposeInternal(): void {
        super.disposeInternal();

        this.modelManager.dispose();
        this.visual.dispose();
        this.history.dispose();
        this.variables.dispose();
        this.selection.dispose();
        this.acts.forEach((x) => x.dispose());
        this.acts.clear();
    }

    async save() {
        await SourceMeshes.flush(this); // their compact form, if still being made
        const data = this.serialize();
        await this.application.storage.put(Constants.DBName, Constants.DocumentTable, this.id, data);

        // The document is saved at this point. The thumbnail and the recents entry are a
        // courtesy — a view that cannot be captured, or a store that refuses the write,
        // must not turn a written document into a failed save (and a missing success toast).
        try {
            const image = this.application.activeView?.toImage();
            await this.application.storage.put(Constants.DBName, Constants.RecentTable, this.id, {
                id: this.id,
                name: this.name,
                date: Date.now(),
                image,
            });
        } catch (error) {
            Logger.warn(`document "${this.name}" saved, but its recent entry could not be written`, error);
        }
    }

    async close() {
        if (window.confirm(I18n.translate("prompt.saveDocument{0}", this.name))) {
            await this.save();
        }

        const views = this.application.views.filter((x) => x.document === this);
        this.application.views.remove(...views);
        this.application.activeView = this.application.views.at(0);
        this.application.documents.delete(this);

        PubSub.default.pub("documentClosed", this);

        Logger.info(`document: ${this.name} closed`);
        this.dispose();
    }

    static async open(application: IApplication, id: string) {
        const data = (await application.storage.get(
            Constants.DBName,
            Constants.DocumentTable,
            id,
        )) as Serialized;
        if (data === undefined) {
            Logger.warn(`document: ${id} not find`);
            return;
        }
        const document = await Document.load(application, data);
        if (document !== undefined) {
            Logger.info(`document: ${document.name} opened`);
        }
        return document;
    }

    static async load(app: IApplication, saved: Serialized): Promise<IDocument | undefined> {
        const readable = migrateDocument(saved);
        if (!readable.ok) {
            alert(I18n.translate(readable.error, readable.version));
            return undefined;
        }
        const data = readable.data;
        const document = new Document(app, data["name"], data["id"]);
        document.history.disabled = true;
        // Before the models: a body's feature chain resolves its parameters against
        // the table, and deserializing a body rebuilds it.
        document.variables.setItems(data["variables"] ?? []);
        document.acts.push(...data["acts"].map((x: Serialized) => Serializer.deserializeObject(document, x)));
        if (data["userData"]) {
            document.userData = data["userData"];
        }

        // before the models: a body refers to its imported mesh by key
        await SourceMeshes.restore(document, data["sourceMeshes"]);
        await document.modelManager.deserialize(data["models"]);
        document.history.disabled = false;
        // A body whose chain fails on open shows only the steps before the failure (or nothing,
        // when the first one fails): that must be said, not look like a fine — or empty — file.
        reportDocumentLoad(document);
        return document;
    }
}
