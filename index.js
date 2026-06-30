const siyuan = require("siyuan");
const {Plugin, Setting, showMessage} = siyuan;

const RAW_ATTR = "data-dtb-content";
const HINT_KEYS = ["((", "[[", "（（", "【【"];
const CLOSE_KEYS = {"((": "))", "[[": "]]", "（（": "））", "【【": "】】"};
const REF_REG = /\(\(([0-9]{14}-[a-z0-9]{7})(?:\s+(["'])(.*?)\2)?\)\)/g;
const REF_DETECT_REG = /\(\([0-9]{14}-[a-z0-9]{7}/;
const ZWSP_REG = /\u200b/g;

const escapeHTML = (value) => String(value || "").replace(/&/g, "&amp;").replace(/</g, "&lt;");
const escapeAttr = (value) => escapeHTML(value).replace(/"/g, "&quot;").replace(/'/g, "&apos;");
const stripHTML = (value) => String(value || "").replace(/<[^>]+>/g, "");
const stripMark = (value) => String(value || "").replace(/<\/?mark>/g, "");

const post = async (url, data) => {
    const response = await fetch(url, {
        method: "POST",
        headers: {"Content-Type": "application/json"},
        body: JSON.stringify(data || {})
    });
    const json = await response.json();
    if (json.code && json.code !== 0) {
        throw new Error(json.msg || url);
    }
    return json.data;
};

module.exports = class DatabaseTextBlockRefsPlugin extends Plugin {
    async onload() {
        this.enabled = true;
        this.refTextCache = new Map();
        this.renderTimer = 0;
        this.hintTimer = 0;
        this.hintRequestId = 0;
        this.hintItems = [];
        this.hintIndex = 0;
        this.hintInput = null;
        this.hintBlock = null;
        this.lastTextCell = null;
        this.settingSwitch = null;

        const settings = await this.loadData("settings.json");
        if (settings && typeof settings === "object" && settings.enabled === false) {
            this.enabled = false;
        }

        this.initSetting();
        this.addTopBar({
            icon: "iconDatabase",
            title: this.i18n.settingTitle || "Database text block refs",
            callback: () => this.toggleEnabled()
        });

        this.onMouseDown = (event) => this.prepareCellForNativeEdit(event);
        this.onKeyDown = (event) => this.handleKeyDown(event);
        this.onInput = (event) => this.handleInput(event);
        this.onClick = (event) => this.handleClick(event);
        document.addEventListener("mousedown", this.onMouseDown, true);
        document.addEventListener("keydown", this.onKeyDown, true);
        document.addEventListener("input", this.onInput, true);
        document.addEventListener("click", this.onClick, true);

        this.observer = new MutationObserver(() => this.queueRender());
        this.observer.observe(document.body, {childList: true, subtree: true, characterData: true});
        this.queueRender();
    }

    onunload() {
        document.removeEventListener("mousedown", this.onMouseDown, true);
        document.removeEventListener("keydown", this.onKeyDown, true);
        document.removeEventListener("input", this.onInput, true);
        document.removeEventListener("click", this.onClick, true);
        this.observer?.disconnect();
        clearTimeout(this.renderTimer);
        clearTimeout(this.hintTimer);
        this.hideHint();
        this.restoreAll();
    }

    initSetting() {
        this.setting = new Setting({
            confirmCallback: () => {
                if (this.settingSwitch) {
                    this.enabled = this.settingSwitch.checked;
                    this.saveSettings();
                    this.enabled ? this.queueRender() : this.restoreAll();
                }
            }
        });
        this.setting.addItem({
            title: this.i18n.enabled || "Enable block references in database text cells",
            description: this.i18n.enabledDesc || "When enabled, text cells support [[/(( block picking and render ((id)) as dynamic block references.",
            direction: "column",
            createActionElement: () => {
                const input = document.createElement("input");
                input.type = "checkbox";
                input.className = "b3-switch";
                input.checked = this.enabled;
                this.settingSwitch = input;
                return input;
            }
        });
    }

    toggleEnabled() {
        this.enabled = !this.enabled;
        this.saveSettings();
        if (this.enabled) {
            this.queueRender();
            showMessage(this.i18n.toggleOn || "Database text block refs enabled");
        } else {
            this.hideHint();
            this.restoreAll();
            showMessage(this.i18n.toggleOff || "Database text block refs disabled");
        }
    }

    saveSettings() {
        this.saveData("settings.json", {enabled: this.enabled}).catch((error) => console.error("save database-text-block-refs settings failed", error));
    }

    queueRender() {
        if (!this.enabled || this.rendering) {
            return;
        }
        clearTimeout(this.renderTimer);
        this.renderTimer = window.setTimeout(() => this.renderAll(), 60);
    }

    renderAll(root = document) {
        if (!this.enabled) {
            return;
        }
        this.rendering = true;
        root.querySelectorAll('.av__cell[data-dtype="text"] .av__celltext').forEach((element) => this.renderCell(element));
        window.setTimeout(() => {
            this.rendering = false;
        }, 0);
    }

    renderCell(textElement) {
        if (textElement.closest(".av__mask")) {
            return;
        }
        const raw = textElement.getAttribute(RAW_ATTR) || textElement.getAttribute("data-content") || textElement.textContent || "";
        if (!REF_DETECT_REG.test(raw)) {
            return;
        }
        const html = this.renderRawText(raw);
        if (textElement.innerHTML === html && textElement.getAttribute(RAW_ATTR) === raw) {
            return;
        }
        textElement.setAttribute(RAW_ATTR, raw);
        textElement.setAttribute("data-content", raw);
        textElement.innerHTML = html;
        this.refreshDynamicRefs(textElement);
    }

    renderRawText(raw) {
        let html = "";
        let lastIndex = 0;
        REF_REG.lastIndex = 0;
        let match;
        while ((match = REF_REG.exec(raw))) {
            html += escapeHTML(raw.substring(lastIndex, match.index));
            const id = match[1];
            const isStatic = match[2] === '"';
            const label = (match[3] || this.refTextCache.get(id) || id).replace(ZWSP_REG, "");
            html += `<span data-type="block-ref" data-id="${escapeAttr(id)}" data-subtype="${isStatic ? "s" : "d"}" data-label="${escapeAttr(label)}" class="dtb-block-ref av__celltext--ref">${escapeHTML(match[0])}</span>`;
            lastIndex = match.index + match[0].length;
        }
        html += escapeHTML(raw.substring(lastIndex));
        return html;
    }

    async refreshDynamicRefs(root) {
        const refs = Array.from(root.querySelectorAll('.dtb-block-ref[data-subtype="d"]'));
        for (const ref of refs) {
            const id = ref.getAttribute("data-id");
            if (!id) {
                continue;
            }
            if (this.refTextCache.has(id)) {
                ref.setAttribute("data-label", this.refTextCache.get(id));
                continue;
            }
            try {
                const text = String(await post("/api/block/getRefText", {id}) || id).replace(ZWSP_REG, "");
                this.refTextCache.set(id, text);
                ref.setAttribute("data-label", text);
            } catch (error) {
                console.warn("database-text-block-refs getRefText failed", error);
            }
        }
    }

    restoreAll() {
        document.querySelectorAll(`[${RAW_ATTR}]`).forEach((element) => this.restoreCell(element));
    }

    restoreCell(textElement) {
        const raw = textElement.getAttribute(RAW_ATTR);
        if (raw === null) {
            return;
        }
        textElement.setAttribute("data-content", raw);
        textElement.innerHTML = escapeHTML(raw);
    }

    prepareCellForNativeEdit(event) {
        const cell = event.target.closest?.('.av__cell[data-dtype="text"]');
        if (!cell) {
            return;
        }
        this.lastTextCell = cell;
        const textElement = cell.querySelector(".av__celltext");
        if (textElement) {
            this.restoreCell(textElement);
            window.setTimeout(() => this.queueRender(), 300);
        }
    }

    handleClick(event) {
        const ref = event.target.closest?.(".dtb-block-ref[data-id]");
        if (!ref) {
            return;
        }
        event.preventDefault();
        event.stopPropagation();
        this.openRef(ref.getAttribute("data-id"));
    }

    openRef(id) {
        if (!id) {
            return;
        }
        const frontend = siyuan.getFrontend?.() || "";
        if (frontend.includes("mobile")) {
            siyuan.openMobileFileById?.(this.app, id);
            return;
        }
        siyuan.openTab?.({app: this.app, doc: {id, action: ["cb-get-focus"]}});
    }

    handleKeyDown(event) {
        const target = event.target;
        if (this.isAVTextInput(target)) {
            this.handleHintKeyDown(event, target);
            return;
        }
        if (["Enter", "F2"].includes(event.key)) {
            const cell = document.querySelector('.av__cell--active[data-dtype="text"], .av__cell--select[data-dtype="text"]');
            if (cell) {
                this.lastTextCell = cell;
                const textElement = cell.querySelector(".av__celltext");
                if (textElement) {
                    this.restoreCell(textElement);
                    window.setTimeout(() => this.queueRender(), 300);
                }
            }
        }
    }

    handleInput(event) {
        const input = event.target;
        if (!this.enabled || !this.isAVTextInput(input)) {
            return;
        }
        const hint = this.getBlockHint(input);
        if (!hint) {
            this.hideHint();
            return;
        }
        clearTimeout(this.hintTimer);
        this.hintTimer = window.setTimeout(() => this.searchRefs(input, hint), 120);
    }

    isAVTextInput(target) {
        return (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement) && target.closest(".av__mask") && this.getActiveTextCell();
    }

    getActiveTextCell() {
        return document.querySelector('.av__cell--active[data-dtype="text"], .av__cell--select[data-dtype="text"]') || this.lastTextCell;
    }

    getBlockHint(input) {
        const caretIndex = input.selectionStart ?? input.value.length;
        const currentLineValue = input.value.substring(0, caretIndex);
        let lastIndex = -1;
        let splitChar = "";
        HINT_KEYS.forEach((key) => {
            let currentLastIndex = currentLineValue.lastIndexOf(key);
            const closeKey = CLOSE_KEYS[key];
            while (currentLastIndex > -1) {
                if (currentLineValue.substring(currentLastIndex - 1, currentLastIndex - 1 + key.length + 1) === key + key.substring(0, 1)) {
                    currentLastIndex--;
                }
                if (!closeKey || currentLineValue.substring(currentLastIndex + key.length).indexOf(closeKey) === -1) {
                    break;
                }
                currentLastIndex = currentLastIndex > 0 ? currentLineValue.lastIndexOf(key, currentLastIndex - 1) : -1;
            }
            if (lastIndex < currentLastIndex) {
                splitChar = key;
                lastIndex = currentLastIndex;
            }
        });
        if (lastIndex === -1) {
            return undefined;
        }
        const key = currentLineValue.substring(lastIndex + splitChar.length);
        if (key.trimStart() === key && key.length < 512) {
            return {splitChar, key, lastIndex, caretIndex};
        }
        return undefined;
    }

    async searchRefs(input, blockHint) {
        const requestId = ++this.hintRequestId;
        this.hintInput = input;
        this.hintBlock = blockHint;
        try {
            const editor = siyuan.getActiveEditor?.(false);
            const data = await post("/api/search/searchRefBlock", {
                k: blockHint.key,
                id: editor?.protyle?.block?.parentID || editor?.protyle?.block?.rootID || "",
                beforeLen: 16,
                rootID: "",
                isDatabase: true,
                isSquareBrackets: ["[[", "【【"].includes(blockHint.splitChar)
            });
            if (requestId !== this.hintRequestId || input !== this.hintInput) {
                return;
            }
            const items = [];
            if (data?.newDoc && blockHint.key.trim()) {
                items.push({type: "new", label: `${this.i18n.newFile || "New file"} ${stripHTML(data.k || blockHint.key)}`, fileName: stripHTML(data.k || blockHint.key)});
            }
            (data?.blocks || []).forEach((block) => {
                const label = block.name || block.refText || stripHTML(block.content) || block.id;
                items.push({type: "block", id: block.id, label, path: block.hPath || "", html: block.content || label});
            });
            this.showHint(input, blockHint, items);
        } catch (error) {
            console.warn("database-text-block-refs search failed", error);
            this.hideHint();
        }
    }

    showHint(input, blockHint, items) {
        if (!items.length) {
            this.hideHint();
            return;
        }
        this.hintItems = items;
        this.hintIndex = 0;
        if (!this.hintElement) {
            this.hintElement = document.createElement("div");
            this.hintElement.className = "dtb-ref-hint b3-list b3-list--background";
            this.hintElement.addEventListener("mousedown", (event) => {
                const itemElement = event.target.closest(".b3-list-item[data-index]");
                if (!itemElement) {
                    return;
                }
                event.preventDefault();
                event.stopPropagation();
                this.chooseHintItem(parseInt(itemElement.dataset.index, 10));
            });
            document.body.appendChild(this.hintElement);
        }
        this.hintBlock = blockHint;
        this.hintElement.innerHTML = items.map((item, index) => {
            const focusClass = index === this.hintIndex ? " b3-list-item--focus" : "";
            if (item.type === "new") {
                return `<div class="b3-list-item${focusClass}" data-index="${index}"><svg class="b3-list-item__graphic"><use xlink:href="#iconFile"></use></svg><span class="b3-list-item__text">${escapeHTML(item.label)}</span></div>`;
            }
            return `<div class="b3-list-item${focusClass}" data-index="${index}"><div class="b3-list-item__first"><svg class="b3-list-item__graphic popover__block" data-id="${escapeAttr(item.id)}"><use xlink:href="#iconFile"></use></svg><span class="b3-list-item__text">${stripMark(item.html)}</span></div><div class="b3-list-item__meta b3-list-item__showall">${escapeHTML(item.path)}</div></div>`;
        }).join("");
        this.positionHint(input);
    }

    positionHint(input) {
        const rect = input.getBoundingClientRect();
        const width = Math.min(Math.max(rect.width, 320), Math.max(window.innerWidth - 16, 240));
        const left = Math.max(8, Math.min(rect.left, window.innerWidth - width - 8));
        const top = Math.min(rect.bottom + 4, window.innerHeight - 80);
        this.hintElement.style.left = `${left}px`;
        this.hintElement.style.top = `${top}px`;
        this.hintElement.style.width = `${width}px`;
    }

    hideHint() {
        clearTimeout(this.hintTimer);
        this.hintInput = null;
        this.hintBlock = null;
        this.hintItems = [];
        this.hintElement?.remove();
        this.hintElement = null;
    }

    handleHintKeyDown(event, input) {
        if (!this.hintElement || input !== this.hintInput) {
            return;
        }
        if (event.key === "ArrowDown") {
            event.preventDefault();
            this.moveHint(1);
        } else if (event.key === "ArrowUp") {
            event.preventDefault();
            this.moveHint(-1);
        } else if (event.key === "Enter" && !event.shiftKey) {
            event.preventDefault();
            event.stopPropagation();
            this.chooseHintItem(this.hintIndex);
        } else if (event.key === "Escape") {
            event.preventDefault();
            this.hideHint();
        }
    }

    moveHint(step) {
        if (!this.hintItems.length) {
            return;
        }
        this.hintIndex = (this.hintIndex + step + this.hintItems.length) % this.hintItems.length;
        this.hintElement.querySelectorAll(".b3-list-item").forEach((element, index) => {
            element.classList.toggle("b3-list-item--focus", index === this.hintIndex);
        });
        this.hintElement.querySelector(".b3-list-item--focus")?.scrollIntoView({block: "nearest"});
    }

    async chooseHintItem(index) {
        const item = this.hintItems[index];
        const input = this.hintInput;
        const blockHint = this.hintBlock;
        if (!item || !input || !blockHint) {
            return;
        }
        try {
            let id = item.id;
            if (item.type === "new") {
                id = await this.createDoc(item.fileName);
            }
            const markdown = `((${id}))`;
            input.value = input.value.substring(0, blockHint.lastIndex) + markdown + input.value.substring(blockHint.caretIndex);
            const caretIndex = blockHint.lastIndex + markdown.length;
            input.focus();
            input.setSelectionRange(caretIndex, caretIndex);
            input.dispatchEvent(new Event("input", {bubbles: true}));
            this.hideHint();
        } catch (error) {
            console.warn("database-text-block-refs insert failed", error);
            showMessage(error.message || String(error));
        }
    }

    async createDoc(name) {
        const editor = siyuan.getActiveEditor?.(false);
        const protyle = editor?.protyle;
        const notebook = protyle?.notebookId || window.siyuan.notebooks?.[0]?.id;
        if (!notebook) {
            throw new Error("Notebook not found");
        }
        const fileName = this.sanitizeDocName(name || "Untitled");
        const data = await post("/api/filetree/createDocWithMd", {
            notebook,
            path: `/${fileName}`,
            parentID: protyle?.notebookId === notebook ? (protyle?.block?.rootID || "") : "",
            markdown: ""
        });
        return typeof data === "string" ? data : data?.id;
    }

    sanitizeDocName(name) {
        return stripHTML(name).replace(/[\\/:*?"<>|]/g, " ").trim().replace(/\s+/g, " ").substring(0, 128) || "Untitled";
    }
};
