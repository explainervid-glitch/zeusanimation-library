// host.jsx — ExtendScript (ES3) for Adobe After Effects
// Functions the ZeusPack panel calls via CSInterface.evalScript.
// Every function returns a JSON STRING: { ok, message, data }.
//
// The AE asset unit is a COMPOSITION inside an .aep project file — the direct
// analog of a Blender collection (.blend) or an Animate symbol (.fla). Because
// an .aep is a binary project we cannot read off disk, importing/enumerating
// its comps must go through AE itself: app.project.importFile() on an .aep
// pulls the whole project in as a folder (comps + their footage/precomps).

// JSON string body, correctly escaped.
//
// Escaping only \ and " is not enough once EXPRESSIONS are being serialized:
// they are routinely multi-line, and a raw newline inside a JSON string is a
// syntax error, so a preset saved on a host using the shim below would not
// parse back. Control characters go out as \uXXXX.
function _escJsonStr(s) {
    s = String(s);
    var out = "", i, c, code, h;
    for (i = 0; i < s.length; i++) {
        c = s.charAt(i);
        code = s.charCodeAt(i);
        if      (c === '"')  out += '\\"';
        else if (c === "\\") out += "\\\\";
        else if (c === "\n") out += "\\n";
        else if (c === "\r") out += "\\r";
        else if (c === "\t") out += "\\t";
        else if (code < 32 || code === 127) {
            h = code.toString(16);
            while (h.length < 4) h = "0" + h;
            out += "\\u" + h;
        }
        else out += c;
    }
    return out;
}

// ── Minimal ES3 JSON.stringify (older ExtendScript has no JSON) ──
if (typeof JSON === "undefined") { JSON = {}; }
if (typeof JSON.stringify !== "function") {
    JSON.stringify = function (obj) {
        var t = typeof obj;
        if (t !== "object" || obj === null) {
            if (t === "string") obj = '"' + _escJsonStr(obj) + '"';
            return String(obj);
        } else {
            var json = [];
            var isArray = (obj && obj.constructor === Array);
            for (var k in obj) {
                if (!obj.hasOwnProperty(k)) continue;
                var v = obj[k]; t = typeof v;
                if (t === "string") { v = '"' + _escJsonStr(v) + '"'; }
                else if (t === "object" && v !== null) { v = JSON.stringify(v); }
                json.push((isArray ? "" : '"' + k + '":') + String(v));
            }
            return (isArray ? "[" : "{") + String(json) + (isArray ? "]" : "}");
        }
    };
}

function _result(ok, message, data) {
    return JSON.stringify({ ok: !!ok, message: message || "", data: (data === undefined ? null : data) });
}

// Snapshot the ids of every CompItem currently in the project.
function _compIdSet(proj) {
    var set = {};
    for (var i = 1; i <= proj.numItems; i++) {
        var it = proj.item(i);
        if (it instanceof CompItem) set[it.id] = true;
    }
    return set;
}


// Simple round-trip check.
function zae_ping(params) {
    return _result(true, "pong from After Effects", { version: (app.version || "") });
}

// Read the active project — proves ZeusPack <-> panel <-> AE works.
function zae_getActiveProjectInfo(params) {
    try {
        var proj = app.project;
        if (!proj) return _result(false, "No project open in After Effects.");
        var comps = [], footage = 0;
        for (var i = 1; i <= proj.numItems; i++) {
            var it = proj.item(i);
            if (it instanceof CompItem) comps.push(it.name);
            else if (it instanceof FootageItem) footage++;
        }
        var data = {
            file:     (proj.file ? proj.file.fsName : ""),
            numItems: proj.numItems,
            comps:    comps,
            footage:  footage
        };
        return _result(true, "Project: " + (proj.file ? proj.file.displayName : "(unsaved)") +
                       " (" + comps.length + " comp(s)).", data);
    } catch (e) {
        return _result(false, "Exception: " + e.toString());
    }
}

// Import a source .aep and report the compositions it brought in, WITHOUT
// touching the active comp. Use this to populate a picker: the app can then
// call import-aep again with a chosen comp to place it, or just keep these.
//
// AE has no API to list comps in an .aep without importing, so this DOES import
// the project (into a folder). If `cleanup` is true and nothing was requested to
// stay, the imported items are removed again after enumeration — but note that
// re-importing per pick is wasteful, so the app should cache this list.
function zae_listAepComps(params) {
    try {
        params = params || {};
        if (!params.aepPath) return _result(false, "No .aep path provided.");
        var f = new File(params.aepPath);
        if (!f.exists) return _result(false, "File not found: " + params.aepPath);

        var proj = app.project;
        if (!proj) return _result(false, "No project open in After Effects.");

        var before = _compIdSet(proj);
        app.beginUndoGroup("ZeusPack: list .aep comps");
        var imported = proj.importFile(new ImportOptions(f));   // whole project as a folder
        var newComps = [];
        for (var i = 1; i <= proj.numItems; i++) {
            var it = proj.item(i);
            if (it instanceof CompItem && !before[it.id]) {
                newComps.push({ name: it.name, id: it.id, width: it.width, height: it.height, duration: it.duration });
            }
        }
        // Optional cleanup — remove what we just imported (enumeration only).
        if (params.cleanup && imported && imported.remove) {
            try { imported.remove(); } catch (e2) {}
        }
        app.endUndoGroup();

        return _result(true, newComps.length + " composition(s) in " + f.name + ".",
                       { file: f.fsName, comps: newComps });
    } catch (e) {
        // Throwing after beginUndoGroup would leave the group open and AE's
        // undo stack confused for the rest of the session.
        try { app.endUndoGroup(); } catch (e3) {}
        return _result(false, "Exception: " + e.toString());
    }
}

// Import a composition from a source .aep into the running project.
//
// AE imports the .aep as a folder (the comp + its dependencies). If a specific
// `comp` name is given, we locate it among the newly-imported comps and:
//   - open it (params.open !== false), and
//   - optionally add it as a layer to the active comp (params.addToActive).
function zae_importAep(params) {
    try {
        params = params || {};
        if (!params.aepPath) return _result(false, "No .aep path provided.");
        var f = new File(params.aepPath);
        if (!f.exists) return _result(false, "File not found: " + params.aepPath);

        var proj = app.project;
        if (!proj) return _result(false, "No project open in After Effects.");

        // Resolve the destination composition (the one we drop the import into
        // as a layer). Prefer the active comp — but clicking the CEP panel can
        // steal focus so proj.activeItem may be null. Fall back to the only
        // pre-existing comp when there's exactly one, so a single working comp
        // is always a valid target.
        var activeBefore = proj.activeItem;
        var destComp = (activeBefore && (activeBefore instanceof CompItem)) ? activeBefore : null;

        var preComps = [];
        for (var pi = 1; pi <= proj.numItems; pi++) {
            var pit = proj.item(pi);
            if (pit instanceof CompItem) preComps.push(pit);
        }
        if (!destComp && preComps.length === 1) destComp = preComps[0];

        var before = _compIdSet(proj);
        app.beginUndoGroup("ZeusPack: import .aep");
        proj.importFile(new ImportOptions(f));

        // Collect the newly-imported comps (CompItem refs, not just names).
        var newComps = [], newRefs = [], target = null;
        var want = params.comp ? String(params.comp) : null;
        for (var i = 1; i <= proj.numItems; i++) {
            var it = proj.item(i);
            if (it instanceof CompItem && !before[it.id]) {
                newComps.push(it.name);
                newRefs.push(it);
                if (want && it.name === want) target = it;
            }
        }

        // No explicit comp asked for → pick the "main" one automatically: the
        // top-level comp that ISN'T used as a layer inside any other imported
        // comp. (Precomps are nested, so they get filtered out.)
        if (!target && newRefs.length) {
            var nested = {};
            for (var a = 0; a < newRefs.length; a++) {
                var comp = newRefs[a];
                for (var L = 1; L <= comp.numLayers; L++) {
                    var src = comp.layer(L).source;
                    if (src && (src instanceof CompItem)) nested[src.id] = true;
                }
            }
            var topLevel = [];
            for (var b = 0; b < newRefs.length; b++) {
                if (!nested[newRefs[b].id]) topLevel.push(newRefs[b]);
            }
            // Prefer the single top-level comp; fall back to the first import.
            target = topLevel.length ? topLevel[0] : newRefs[0];
        }

        // Add the chosen comp directly into the destination composition as a
        // layer. Default ON — pass addToActive:false to only import + open.
        var placed = false, opened = false;
        if (target) {
            if (params.addToActive !== false && destComp && destComp.id !== target.id) {
                // The asset comp keeps its own duration — the placed layer's out
                // point is left at the source comp's length, not stretched to
                // fill the destination timeline.
                var newLayer = destComp.layers.add(target);
                try { newLayer.selected = true; } catch (eSel) {}
                // Default ON: an added comp layer starts un-collapsed, so it
                // renders through its own resolution/motion-blur pass instead
                // of the parent's — visible as soft edges on vector content
                // (shapes, text) after a scale or rotation. Continuously
                // rasterizing (AE's "Collapse Transformations" switch)
                // composites it straight into the parent comp's own render.
                // Pass collapse:false to opt out.
                if (params.collapse !== false) {
                    try { newLayer.collapseTransformation = true; } catch (eColl) {}
                }
                // Bring the destination comp to the front so the placement is
                // visible even if the panel had stolen focus.
                try { destComp.openInViewer(); } catch (eView) {}
                placed = true;
            }
            if (!placed && params.open !== false) { target.openInViewer(); opened = true; }
        }
        app.endUndoGroup();

        var msg = "Imported '" + f.name + "' (" + newComps.length + " comp(s))";
        if (want && !target) msg += ". Comp '" + want + "' was not found in the project.";
        else if (target) {
            msg += ": '" + target.name + "'" +
                   (placed ? " added to '" + destComp.name + "'"
                           : (opened ? " opened"
                                     : (destComp ? " ready in project"
                                                 : " ready in project (no active comp to drop into)")));
        }
        return _result(true, msg, {
            file: f.fsName, comps: newComps, target: (target ? target.name : null),
            targetFound: !!target, opened: opened, placed: placed,
            dest: (destComp ? destComp.name : null)
        });
    } catch (e) {
        try { app.endUndoGroup(); } catch (e3) {}
        return _result(false, "Exception: " + e.toString());
    }
}

// ═══════════════════════════════════════════════════════════════
//  PRESET BROWSER (.ffx)
// ═══════════════════════════════════════════════════════════════
// Animation presets are plain files on disk, so unlike comps they can be
// enumerated without going through the project. The panel lists them and shows
// a preview taken from a sibling media file of the same base name:
//
//   Glow Pop.ffx
//   Glow Pop.mp4     ← preview, picked up automatically
//
// NOTE: saving a preset cannot be scripted — "Save Animation Preset" is a menu
// command with no path argument. Presets are authored in AE the normal way;
// this browser only reads, previews and applies them.

var _PREVIEW_EXTS = ["mp4", "webm", "png", "jpg", "jpeg", "gif"];
var _MAX_PRESETS  = 600;    // guard: a deep preset tree shouldn't hang the panel
var _MAX_DEPTH    = 4;

// Preset roots offered in the panel's dropdown. Zeus first and default; the
// User Presets entry has no fixed path because the folder is named after the
// AE version ("After Effects 2026") and is resolved at runtime.
var _ZEUS_ROOT = "W:\\AE PACK ZEUSANIMATION";

// After Effects drops "Adobe After Effects Auto-Save" next to whatever project
// it is working on, and it would otherwise show up as a category. categories.json
// is the real fix; this is the safety net for folders with no manifest yet.
var _IGNORED_FOLDER = /auto[\- ]?save/i;

var _CATEGORIES_FILE = "categories.json";

// Marks a preset as belonging to a composition asset in the same folder:
// "Cursors.aep" owns "Cursors__Hover Effects.zfx". See _walkPresets.
var _OWNER_SEP = "__";

// ExtendScript's JSON support is inconsistent across AE versions — parse with
// JSON.parse when it exists, otherwise with json2's validated eval.
//
// Never a bare eval. These files (.zfx presets, categories.json) live on a
// shared drive, and eval("(" + txt + ")") runs whatever they contain as
// ExtendScript — which can call system.callSystem. The validation below is
// json2.js's: it reduces the text to JSON punctuation and refuses anything
// else, so only a real JSON document ever reaches eval. Text that native
// JSON.parse rejects is NOT retried through eval; it is simply not JSON.
function _parseJson(txt) {
    if (txt === null || txt === undefined) return null;
    var s = String(txt);
    if (s.charCodeAt(0) === 0xFEFF) s = s.substring(1);      // UTF-8 BOM

    if (typeof JSON !== "undefined" && typeof JSON.parse === "function") {
        try { return JSON.parse(s); } catch (e) { return null; }
    }

    // Characters some engines mishandle inside eval'd strings (json2's `rx_dangerous`).
    s = s.replace(/[\u0000\u00ad\u0600-\u0604\u070f\u17b4\u17b5\u200c-\u200f\u2028-\u202f\u2060-\u206f\ufeff\ufff0-\uffff]/g,
        function (a) { return "\\u" + ("0000" + a.charCodeAt(0).toString(16)).slice(-4); });

    var probe = s
        .replace(/\\(?:["\\\/bfnrt]|u[0-9a-fA-F]{4})/g, "@")
        .replace(/"[^"\\\n\r]*"|true|false|null|-?\d+(?:\.\d*)?(?:[eE][+\-]?\d+)?/g, "]")
        .replace(/(?:^|:|,)(?:\s*\[)+/g, "");
    if (!/^[\],:{}\s]*$/.test(probe)) return null;

    try { return eval("(" + s + ")"); } catch (e2) { return null; }
}

// Declared categories, or null when there is no manifest (caller then falls
// back to discovering folders).
// Accepts ["A","B"] or { "categories": ["A","B"] } — same shape ZeusPack's
// categories*.json files use.
//
// A file that EXISTS but fails to parse also returns null, which used to be
// indistinguishable from "no manifest" — so a hand-edited categories.json with
// a syntax error silently reopened unrestricted folder discovery (the exact
// hole the manifest exists to close, including Auto-Save) with no sign
// anything was wrong. _categoriesCorrupt lets a caller that cares
// (zae_listPresets) tell the two apart and warn instead of staying silent.
var _categoriesCorrupt = false;

function _readCategories(rootFolder) {
    _categoriesCorrupt = false;
    var f = new File(rootFolder.fsName + "/" + _CATEGORIES_FILE);
    if (!f.exists) return null;
    // UTF-8, matching _writeCategories. Read with the default (system code
    // page) encoding, a name like "Animación" came back as "AnimaciÃ³n": it
    // no longer matched its folder, so the scan hid it, and Refresh's prune
    // then deleted it from the shared manifest as "missing".
    var txt = _readText(f);
    if (txt === null) { _categoriesCorrupt = true; return null; }

    var data = _parseJson(txt);
    if (!data) { _categoriesCorrupt = true; return null; }
    var arr = (data.length === undefined && data.categories) ? data.categories : data;
    if (!arr || arr.length === undefined) { _categoriesCorrupt = true; return null; }

    var out = [];
    for (var i = 0; i < arr.length; i++) {
        var s = String(arr[i]).replace(/^\s+|\s+$/g, "");
        if (s) out.push(s);
    }
    return out;
}

// Written by hand as pretty JSON: this file is meant to be readable and
// editable on the shared drive, and the ES3 stringify shim emits one long line.
function _writeCategories(rootFolder, list) {
    var f = new File(rootFolder.fsName + "/" + _CATEGORIES_FILE);
    var s = "[\n";
    for (var i = 0; i < list.length; i++) {
        s += '  "' + String(list[i]).replace(/\\/g, "\\\\").replace(/"/g, '\\"') + '"'
           + (i < list.length - 1 ? "," : "") + "\n";
    }
    s += "]\n";
    f.encoding = "UTF-8";
    f.open("w");
    f.write(s);
    f.close();
    return true;
}

// Drop declared categories whose folder no longer exists.
//
// categories.json is what draws the rail, so a folder deleted in Explorer keeps
// its (now empty) row until the manifest catches up. This is deliberately NOT
// part of every scan: on a shared network root, a folder that is briefly
// unreachable would otherwise be quietly dropped from a file the whole team
// reads. The panel asks for it only when the user clicks Refresh.
//
// Returns null when nothing changed, so the file is only rewritten when it must
// be.
function _pruneCategories(rootFolder, declared) {
    var kept = [], gone = [];
    for (var i = 0; i < declared.length; i++) {
        var n = declared[i];
        if (new Folder(rootFolder.fsName + "/" + n).exists) kept.push(n);
        else gone.push(n);
    }
    if (!gone.length) return null;
    _writeCategories(rootFolder, kept);
    return { categories: kept, removed: gone };
}

function _inList(list, name) {
    for (var i = 0; i < list.length; i++) if (list[i] === name) return true;
    return false;
}

// The roots the panel's path dropdown offers.
function zae_presetRoots(params) {
    var roots = [];

    var zeus = new Folder(_ZEUS_ROOT);
    roots.push({ id: "zeus", label: "Zeus Presets", path: _ZEUS_ROOT, exists: zeus.exists });

    var found = _findUserPresetFolders();
    roots.push({
        id: "user", label: "User Presets",
        path: found.length ? found[0].path : "",
        exists: found.length > 0
    });

    // Browsed folders, remembered on disk (see _readPanelSettings). Listed even
    // while offline — a disconnected network folder shows as "(offline)" and
    // comes back on its own, instead of vanishing from the list.
    var settings = _readPanelSettings();
    for (var i = 0; i < settings.customRoots.length; i++) {
        var p = String(settings.customRoots[i]);
        var fo = new Folder(p);
        roots.push({ id: "custom:" + p, label: _baseName(fo) || p, path: p,
                     exists: fo.exists, custom: true });
    }

    return _result(true, "ok", { roots: roots, defaultId: "zeus", lastDir: settings.lastDir });
}

// Create a category folder and record it in categories.json.
function zae_addCategory(params) {
    try {
        var root   = params && params.root   ? String(params.root)   : "";
        var name   = params && params.name   ? String(params.name)   : "";
        var parent = params && params.parent ? String(params.parent) : "";
        name = name.replace(/^\s+|\s+$/g, "");

        if (!root) return _result(false, "No folder given.");
        if (!name) return _result(false, "Enter a category name.");
        // Keep it a single folder name — no traversal, no reserved characters.
        if (/[\\\/:\*\?"<>\|]/.test(name)) return _result(false, 'Name cannot contain \\ / : * ? " < > |');
        if (name === "." || name === "..") return _result(false, "Invalid name.");

        var rootFolder = new Folder(root);
        if (!rootFolder.exists) return _result(false, "Folder not found: " + root);

        // A parent means this is a SUBcategory. Those are discovered by the
        // scan rather than declared, so only top-level ones touch the manifest.
        var parentFolder = _ensureFolder(root, parent);
        if (!parentFolder) return _result(false, "Could not open " + (parent || "the preset root"));

        var dir = new Folder(parentFolder.fsName + "/" + name);
        var createdFolder = false;
        if (!dir.exists) {
            if (!dir.create()) return _result(false, "Could not create folder: " + name);
            createdFolder = true;
        }

        if (parent) {
            return _result(true,
                createdFolder ? 'Added "' + parent + "/" + name + '"'
                              : '"' + parent + "/" + name + '" already exists',
                { categories: null, created: createdFolder, parent: parent });
        }

        var cats = _readCategories(rootFolder);
        // No manifest yet: seed it from the folders already there, so switching
        // to declared categories doesn't silently hide existing presets.
        if (cats === null) {
            cats = [];
            var entries = rootFolder.getFiles();
            for (var i = 0; i < entries.length; i++) {
                var e = entries[i];
                if (!(e instanceof Folder)) continue;
                var n = _baseName(e);
                if (n.charAt(0) === "." || _IGNORED_FOLDER.test(n)) continue;
                if (!_inList(cats, n)) cats.push(n);
            }
        }
        var already = _inList(cats, name);
        if (!already) cats.push(name);

        cats.sort(function (a, b) { return a.toLowerCase() < b.toLowerCase() ? -1 : 1; });
        _writeCategories(rootFolder, cats);

        return _result(true,
            already && !createdFolder ? '"' + name + '" already exists' : 'Added "' + name + '"',
            { categories: cats, created: createdFolder });
    } catch (e) {
        return _result(false, "Exception: " + e.toString());
    }
}

// ExtendScript's File.name is URI-encoded; displayName is not always present on
// older hosts, so fall back through both.
function _baseName(f) {
    var n = "";
    try { n = f.displayName; } catch (e) {}
    if (!n) { try { n = decodeURI(f.name); } catch (e2) { n = String(f.name); } }
    return n;
}

function _extOf(name) {
    var i = String(name).lastIndexOf(".");
    return i === -1 ? "" : String(name).substring(i + 1).toLowerCase();
}

function _stripExt(name) {
    var i = String(name).lastIndexOf(".");
    return i === -1 ? String(name) : String(name).substring(0, i);
}

function _isPreviewExt(ext) {
    for (var i = 0; i < _PREVIEW_EXTS.length; i++) if (_PREVIEW_EXTS[i] === ext) return true;
    return false;
}

// Is this path on disk RIGHT NOW?
//
// ExtendScript File objects cache their filesystem state, and a file written by
// After Effects *through* the object — saveFrameToPng, the render queue — does
// not reliably refresh it. Reusing the object that was used to delete the old
// file left `exists` reporting the state from before the write, so a successful
// export was announced as "Render finished but no file was written".
//
// A freshly constructed File re-stats. If even that says no, read the directory,
// which cannot be answered from a stale per-file cache.
function _fileAppeared(path) {
    var f;
    try {
        f = new File(path);
        if (f.exists) return true;
    } catch (e) { return false; }

    var dir = null, want = "";
    try { dir = f.parent; want = _baseName(f).toLowerCase(); } catch (e2) { return false; }
    if (!dir || !dir.exists || !want) return false;

    var entries;
    try { entries = dir.getFiles(); } catch (e3) { return false; }
    if (!entries) return false;
    for (var i = 0; i < entries.length; i++) {
        if (entries[i] instanceof Folder) continue;
        if (_baseName(entries[i]).toLowerCase() === want) return true;
    }
    return false;
}

// Delete `file`, reporting whether it is gone rather than what remove() said.
// remove() returns false for a file that was already deleted, and the same
// caching that breaks `exists` can make it lie — so the disk gets the last word.
function _removedFile(file) {
    var ok = false;
    try { ok = file.remove(); } catch (e) { ok = false; }
    if (ok) return true;
    return !_fileAppeared(file.fsName);
}

// Both an .mp4 and a .png preview can exist for the same asset now that each
// can be exported separately. Rank them so the grid's choice is deterministic
// rather than "whichever the directory listing returned last" — motion beats a
// still.
function _previewRank(ext) {
    for (var i = 0; i < _PREVIEW_EXTS.length; i++) if (_PREVIEW_EXTS[i] === ext) return i;
    return 99;
}

// Every "…/Documents/Adobe/After Effects */User Presets" on this machine.
// Scanning beats deriving the folder from app.version: the directory is named
// "After Effects CC 2018" on old builds and "After Effects 2024" on new ones,
// and a user may have several installed.
function _findUserPresetFolders() {
    var out = [];
    try {
        var adobe = new Folder(Folder.myDocuments.fsName + "/Adobe");
        if (!adobe.exists) return out;
        var dirs = adobe.getFiles();
        for (var i = 0; i < dirs.length; i++) {
            var d = dirs[i];
            if (!(d instanceof Folder)) continue;
            if (String(_baseName(d)).indexOf("After Effects") !== 0) continue;
            var up = new Folder(d.fsName + "/User Presets");
            if (up.exists) out.push({ path: up.fsName, label: _baseName(d), modified: (up.modified ? up.modified.getTime() : 0) });
        }
    } catch (e) {}
    out.sort(function (a, b) { return b.modified - a.modified; });   // newest install first
    return out;
}

function zae_userPresetsPath(params) {
    var found = _findUserPresetFolders();
    if (!found.length) {
        return _result(false, "No User Presets folder found under Documents/Adobe.", { folders: [] });
    }
    return _result(true, found[0].path, { path: found[0].path, folders: found });
}

// Native folder picker, so the user can point at a shared preset library
// instead of their local User Presets.
function zae_pickPresetFolder(params) {
    try {
        var start = (params && params.path) ? new Folder(params.path) : Folder.myDocuments;
        var picked = start.selectDlg("Choose a folder containing .ffx presets");
        if (!picked) return _result(false, "Cancelled.");
        return _result(true, picked.fsName, { path: picked.fsName });
    } catch (e) {
        return _result(false, "Exception: " + e.toString());
    }
}

// ── Remembered library folders ───────────────────────────────────────────────
// Browsed library folders and the last one opened, kept in a small JSON file
// under %APPDATA%\ZeusPack rather than in the panel's localStorage.
//
// localStorage is NOT durable enough for this. CEP keys a panel's storage by
// the exact host version (…\cep_cache\AEFT_26.2_<id> vs AEFT_26.3_<id>), so
// every After Effects update silently starts the panel from empty storage — the
// browsed folder "disappeared" on the next launch. A file the host owns
// survives updates, and every AE version on the machine shares it.
var _MAX_CUSTOM_ROOTS = 8;

function _panelSettingsFile() {
    var dir = new Folder(Folder.userData.fsName + "/ZeusPack");
    if (!dir.exists) { try { dir.create(); } catch (e) {} }
    return new File(dir.fsName + "/ae_panel_settings.json");
}

function _readPanelSettings() {
    var f = _panelSettingsFile();
    var d = f.exists ? _parseJson(_readText(f)) : null;
    if (!d || typeof d !== "object") d = {};
    if (!d.customRoots || d.customRoots.length === undefined) d.customRoots = [];
    if (typeof d.lastDir !== "string") d.lastDir = "";
    return d;
}

function _writePanelSettings(d) {
    var list = [], i;
    for (i = 0; i < d.customRoots.length; i++) {
        list.push('    "' + _escJsonStr(d.customRoots[i]) + '"');
    }
    var txt = "{\n  \"lastDir\": \"" + _escJsonStr(d.lastDir || "") + "\",\n"
            + "  \"customRoots\": [\n" + list.join(",\n") + (list.length ? "\n" : "") + "  ]\n}\n";
    return _writeTextAtomic(_panelSettingsFile(), txt);
}

// Windows paths compare case-insensitively and with either slash.
function _samePath(a, b) {
    var na = String(a || "").replace(/[\\\/]+$/, "").replace(/\//g, "\\");
    var nb = String(b || "").replace(/[\\\/]+$/, "").replace(/\//g, "\\");
    if (String($.os).indexOf("Windows") !== -1) { na = na.toLowerCase(); nb = nb.toLowerCase(); }
    return na === nb;
}

// The fixed roots, so a remembered folder that IS one of them is not listed twice.
function _isBuiltInRoot(path) {
    if (_samePath(path, _ZEUS_ROOT)) return true;
    var found = _findUserPresetFolders();
    return found.length > 0 && _samePath(path, found[0].path);
}

// Record a folder the user chose: it becomes the one opened next launch, and
// (unless it is a built-in root) a permanent dropdown entry, newest first.
function zae_rememberFolder(params) {
    try {
        var path = params && params.path ? String(params.path) : "";
        if (!path) return _result(false, "No folder given.");
        var d = _readPanelSettings();
        d.lastDir = path;
        if (!_isBuiltInRoot(path)) {
            var kept = [path];
            for (var i = 0; i < d.customRoots.length; i++) {
                if (!_samePath(d.customRoots[i], path)) kept.push(String(d.customRoots[i]));
            }
            d.customRoots = kept.slice(0, _MAX_CUSTOM_ROOTS);
        }
        if (!_writePanelSettings(d)) return _result(false, "Could not save the panel settings.");
        return _result(true, "ok", { lastDir: d.lastDir, customRoots: d.customRoots });
    } catch (e) {
        return _result(false, "Exception: " + e.toString());
    }
}

// Drop a browsed folder from the dropdown (the folder itself is untouched).
function zae_forgetFolder(params) {
    try {
        var path = params && params.path ? String(params.path) : "";
        var d = _readPanelSettings(), kept = [];
        for (var i = 0; i < d.customRoots.length; i++) {
            if (!_samePath(d.customRoots[i], path)) kept.push(String(d.customRoots[i]));
        }
        d.customRoots = kept;
        if (_samePath(d.lastDir, path)) d.lastDir = "";
        if (!_writePanelSettings(d)) return _result(false, "Could not save the panel settings.");
        return _result(true, "Removed from the list", { customRoots: kept });
    } catch (e) {
        return _result(false, "Exception: " + e.toString());
    }
}

// ── Bundle folders ───────────────────────────────────────────────────────────
// A composition that needs external footage is normally stored as a folder:
// After Effects' Collect Files writes "<name> folder/" holding "<name>.aep",
// "(Footage)/" and a report. That folder is an ASSET, not a category — walking
// into it would add a phantom row to the rail for something the user never
// meant as a category.
//
// The signature is exactly one .aep plus a corroborating sign: collected
// footage, a Collect Files report, or the "… folder" naming. A category that
// simply holds several projects never matches, because it has more than one
// .aep; a folder holding a .ffx is a preset directory and is left alone.
var _FOOTAGE_FOLDER = /^\(footage\)$/i;

function _bundleAep(folder) {
    var entries;
    try { entries = folder.getFiles(); } catch (e) { return null; }
    if (!entries) return null;

    var aep = null, aepCount = 0, hasFootage = false, reports = {};
    var found = [];                       // every .ffx / .zfx in here
    for (var i = 0; i < entries.length; i++) {
        var e = entries[i];
        var n = _baseName(e);
        if (e instanceof Folder) {
            if (_FOOTAGE_FOLDER.test(n)) hasFootage = true;
            continue;
        }
        var ext = _extOf(n), base = _stripExt(n);
        if (ext === "aep") { aepCount++; aep = { file: e, base: base }; }
        else if (ext === "ffx" || ext === _ZFX_EXT) found.push({ file: e, base: base, ext: ext });
        else if (ext === "txt" && / Report$/i.test(base)) {
            reports[base.replace(/ Report$/i, "").toLowerCase()] = true;
        }
    }
    if (aepCount !== 1 || !aep) return null;

    // A preset kind in here normally means this is a preset DIRECTORY rather
    // than a collected bundle, and disqualifies the folder.
    //
    // Except one named "<the project>__<label>", which belongs to the project
    // sitting beside it. Those are part of this asset, not evidence that the
    // folder is something else. Without this exception, dropping one preset
    // into a collected folder stopped it being an asset at all: the folder
    // turned into a category row holding two unrelated cards, which is exactly
    // the "it is still separate from the comp" symptom.
    var pre = (aep.base + _OWNER_SEP).toLowerCase();
    var owned = [], stray = 0;
    for (i = 0; i < found.length; i++) {
        var bl = found[i].base.toLowerCase();
        if (bl.length > pre.length && bl.substring(0, pre.length) === pre) {
            // The .ffx twin of an owned .zfx is its legacy sibling, so it is
            // not stray either; only the .zfx becomes an attachment.
            if (found[i].ext === _ZFX_EXT) {
                owned.push({
                    name: found[i].base.substring(pre.length),
                    path: found[i].file.fsName,
                    base: found[i].base
                });
            }
        } else stray++;
    }
    if (stray) return null;

    var dirName = _baseName(folder);
    var named   = dirName.toLowerCase() === (aep.base + " folder").toLowerCase();
    if (!hasFootage && !named && !reports[aep.base.toLowerCase()]) return null;
    aep.presets = owned;
    return aep;
}

// The bundle's own preview, rendered next to the project inside it. A file
// named after the project wins; anything else in the folder is a fallback so a
// hand-dropped preview still shows.
function _bundlePreview(folder, base) {
    var entries;
    try { entries = folder.getFiles(); } catch (e) { return null; }
    if (!entries) return null;

    var best = null, bestScore = 1e9, lower = String(base).toLowerCase();
    for (var i = 0; i < entries.length; i++) {
        var e = entries[i];
        if (e instanceof Folder) continue;
        var n = _baseName(e), ext = _extOf(n);
        if (!_isPreviewExt(ext)) continue;
        var score = (_stripExt(n).toLowerCase() === lower ? 0 : 100) + _previewRank(ext);
        if (score >= bestScore) continue;
        var mt = 0;
        try { mt = e.modified ? e.modified.getTime() : 0; } catch (eM) {}
        best = { path: e.fsName, ext: ext, mtime: mt };
        bestScore = score;
    }
    return best;
}

// Is this .zfx a Text preset? Reads only the file's HEAD, not the whole thing:
// the base64 payload can be megabytes, and the scan may hit hundreds of files.
// assetType is written near the top of the doc (see zae_savePresetPlus), so a
// small read finds it. Absent (older files) reads back as FX+.
function _zfxIsText(file) {
    try {
        var f = (file instanceof File) ? file : new File(file);
        if (!f.exists) return false;
        f.encoding = "UTF-8";
        if (!f.open("r")) return false;
        var head = "";
        try { head = f.read(1024); } catch (eR) { head = ""; }
        f.close();
        return /"assetType"\s*:\s*"text"/.test(String(head));
    } catch (e) { return false; }
}

// Recursive .ffx walk. Collects previews per directory so a folder is only
// listed once no matter how many presets it holds.
// `allowed` (an array, or null) gates which TOP-LEVEL folders are entered.
// Non-null means categories.json declared the list, so anything else — most
// importantly After Effects' Auto-Save folder — is skipped entirely.
function _walkPresets(folder, depth, relPrefix, acc, allowed) {
    // Both caps cut the scan short of what's actually on disk, so both must
    // mark the result truncated — only the count cap used to, which left a
    // folder tree deeper than _MAX_DEPTH silently missing cards with no
    // "list truncated" notice anywhere in the panel.
    if (depth > _MAX_DEPTH || acc.presets.length >= _MAX_PRESETS) { acc.truncated = true; return; }

    var entries;
    try { entries = folder.getFiles(); } catch (e) { return; }
    if (!entries) return;

    var subFolders = [];
    var zfx = [];             // [{ file, base }] — ZeusPack presets (.zfx)
    var ffx = [];             // [{ file, base }] — animation presets
    var aep = [];             // [{ file, base }] — projects
    var previews = {};        // base name (lowercased) → { path, ext }
    var projects = {};        // base name (lowercased) → .aep path
    var legacy   = {};        // base name (lowercased) → sibling .ffx path

    for (var i = 0; i < entries.length; i++) {
        var e = entries[i];
        if (e instanceof Folder) { subFolders.push(e); continue; }
        var name = _baseName(e);
        var ext  = _extOf(name);
        var base = _stripExt(name);
        if (ext === _ZFX_EXT) zfx.push({ file: e, base: base });
        else if (ext === "ffx") {
            ffx.push({ file: e, base: base });
            legacy[base.toLowerCase()] = e.fsName;
        }
        else if (ext === "aep") {
            aep.push({ file: e, base: base });
            projects[base.toLowerCase()] = e.fsName;
        } else if (_isPreviewExt(ext)) {
            var pk = base.toLowerCase();
            var prev = previews[pk];
            if (!prev || _previewRank(ext) < _previewRank(prev.ext)) {
                // mtime rides along so the panel can cache-bust the file:// URL
                // after a re-render — see fileUrl() in panel.js.
                var mt = 0;
                try { mt = e.modified ? e.modified.getTime() : 0; } catch (eM) {}
                previews[pk] = { path: e.fsName, ext: ext, mtime: mt };
            }
        }
    }

    // Precedence: .zfx > .ffx > .aep. A .zfx embeds the .ffx's bytes, so a
    // same-named .ffx beside it is the legacy sibling the old command wrote,
    // not a second asset — exactly as an .aep sharing a preset's name is that
    // preset's preview project rather than a card of its own.
    var claimed = {};
    var j, key, pv;

    // ── Presets that belong to a composition ─────────────────────────────────
    // "Cursors.aep" plus "Cursors__Hover Effects.zfx" is ONE asset: the comp,
    // with that preset attached to it. The link is the file name, so it is
    // visible in Explorer and needs no manifest and no per-file UI.
    //
    // A double underscore rather than a single one, a dash or a dot: those all
    // turn up inside ordinary preset names, and a false pairing would hide a
    // preset inside a comp card it has nothing to do with. "__" has to be typed
    // on purpose.
    //
    // SAME FOLDER ONLY, and that falls out of the structure rather than being
    // enforced: this function runs once per directory, so the owner map below
    // is built only from the .aep files sitting alongside. Two categories can
    // each hold a "Cursors.aep" without either seeing the other's presets.
    //
    // The prefix must match an .aep that is ACTUALLY going to be a Comp card.
    // A .zfx or .ffx sharing the .aep's own name makes that .aep a preview
    // project instead, and attaching to a card that is never drawn would just
    // lose the preset.
    // Any base that becomes a card can own "<base>__<label>.zfx" children, not
    // just a comp: "Idle Loop.zfx" owns "Idle Loop__Position.zfx" exactly as
    // "Cursors.aep" owns "Cursors__Hover Effects.zfx". The child is hidden as a
    // card of its own and attached to the owner card instead.
    var ownerOf = {};      // base (lower) -> true, for every base that is a card
    for (j = 0; j < aep.length; j++) ownerOf[aep[j].base.toLowerCase()] = true;
    for (j = 0; j < zfx.length; j++) ownerOf[zfx[j].base.toLowerCase()] = true;
    for (j = 0; j < ffx.length; j++) ownerOf[ffx[j].base.toLowerCase()] = true;

    var owned = {};        // .aep base (lower) -> [{ name, path, base }]
    var isOwned = {};      // .zfx base (lower) -> true, so it gets no card of its own
    for (j = 0; j < zfx.length; j++) {
        var zb = zfx[j].base;
        var cut = zb.indexOf(_OWNER_SEP);
        if (cut <= 0) continue;
        var ownerKey = zb.substring(0, cut).toLowerCase();
        if (!ownerOf[ownerKey]) continue;
        var label = zb.substring(cut + _OWNER_SEP.length).replace(/^\s+|\s+$/g, "");
        if (!label) continue;
        if (!owned[ownerKey]) owned[ownerKey] = [];
        owned[ownerKey].push({ name: label, path: zfx[j].file.fsName, base: zb,
                               textType: _zfxIsText(zfx[j].file) });
        isOwned[zb.toLowerCase()] = true;
    }

    for (j = 0; j < zfx.length; j++) {
        if (acc.presets.length >= _MAX_PRESETS) { acc.truncated = true; return; }
        key = zfx[j].base.toLowerCase();
        // Claimed either way, so a same-named .ffx stays the legacy sibling
        // rather than surfacing as a card once its .zfx is attached elsewhere.
        claimed[key] = true;
        if (isOwned[key]) continue;
        pv = previews[key] || null;
        acc.presets.push({
            kind:        "presetplus",          // ZeusPack preset (.zfx)
            textType:    _zfxIsText(zfx[j].file), // Text preset vs plain FX+
            name:        zfx[j].base,
            path:        zfx[j].file.fsName,
            folder:      relPrefix || "",
            preview:     pv ? pv.path : "",
            previewKind: pv ? (pv.ext === "mp4" || pv.ext === "webm" ? "video" : "image") : "",
            previewMtime: pv ? pv.mtime : 0,
            project:     projects[key] || "",
            legacy:      legacy[key] || "",     // the .ffx sibling, if one is kept
            bundle:      "",
            // "<this preset>__<label>.zfx" children attached to this card.
            presets:     owned[key] || []
        });
    }

    for (j = 0; j < ffx.length; j++) {
        if (acc.presets.length >= _MAX_PRESETS) { acc.truncated = true; return; }
        key = ffx[j].base.toLowerCase();
        if (claimed[key]) continue;
        claimed[key] = true;
        pv = previews[key] || null;
        acc.presets.push({
            kind:        "preset",              // animation preset (.ffx)
            name:        ffx[j].base,
            path:        ffx[j].file.fsName,
            folder:      relPrefix || "",
            preview:     pv ? pv.path : "",
            previewKind: pv ? (pv.ext === "mp4" || pv.ext === "webm" ? "video" : "image") : "",
            previewMtime: pv ? pv.mtime : 0,
            // The .aep the preview was rendered from, when one exists.
            project:     projects[key] || "",
            bundle:      "",
            // "<this preset>__<label>.zfx" children attached to this card.
            presets:     owned[key] || []
        });
    }

    // Fallback: a project with no preset of the same name is a composition asset.
    for (j = 0; j < aep.length; j++) {
        if (acc.presets.length >= _MAX_PRESETS) { acc.truncated = true; return; }
        key = aep[j].base.toLowerCase();
        if (claimed[key]) continue;
        pv = previews[key] || null;
        acc.presets.push({
            kind:        "comp",                // composition (.aep)
            name:        aep[j].base,
            path:        aep[j].file.fsName,
            folder:      relPrefix || "",
            preview:     pv ? pv.path : "",
            previewKind: pv ? (pv.ext === "mp4" || pv.ext === "webm" ? "video" : "image") : "",
            previewMtime: pv ? pv.mtime : 0,
            project:     aep[j].file.fsName,    // it IS the project
            bundle:      "",
            // .zfx files named "<this comp>__<label>". Empty for most comps.
            presets:     owned[key] || []
        });
    }

    for (var k = 0; k < subFolders.length; k++) {
        var sub = subFolders[k];
        var nm  = _baseName(sub);
        if (nm.charAt(0) === ".") continue;
        if (_IGNORED_FOLDER.test(nm)) continue;

        // A collected project folder is one asset — emit a card for it and do
        // not descend. Checked before the `allowed` gate so a bundle dropped at
        // the preset root still shows even though it is not a category.
        var bun = _bundleAep(sub);
        if (bun) {
            if (acc.presets.length >= _MAX_PRESETS) { acc.truncated = true; return; }
            var bpv = _bundlePreview(sub, bun.base);
            acc.presets.push({
                kind:        "comp",
                name:        bun.base,
                path:        bun.file.fsName,
                // The card belongs to the category the bundle sits in, not to
                // the bundle folder itself.
                folder:      relPrefix || "",
                preview:     bpv ? bpv.path : "",
                previewKind: bpv ? (bpv.ext === "mp4" || bpv.ext === "webm" ? "video" : "image") : "",
                previewMtime: bpv ? bpv.mtime : 0,
                project:     bun.file.fsName,
                // Set only for bundles: the asset's folder relative to the
                // preset root. Move and rename act on this instead of on loose
                // files, so the footage travels with the project.
                bundle:      relPrefix ? (relPrefix + "/" + nm) : nm,
                // Presets inside the collected folder that belong to its
                // project. They already travel with it, since move and delete
                // act on the whole folder.
                presets:     bun.presets || []
            });
            continue;
        }

        // Only the top level is gated — once inside a declared category, its
        // own subfolders are walked normally.
        if (depth === 0 && allowed && !_inList(allowed, nm)) continue;
        var subPath = relPrefix ? (relPrefix + "/" + nm) : nm;
        // Record the folder itself, not just what's in it — otherwise a
        // subcategory with nothing inside it yet (freshly made with New
        // Folder…) leaves no trace in `presets` and never appears in the rail,
        // unlike a declared top-level category, which shows even when empty.
        acc.folders.push(subPath);
        _walkPresets(sub, depth + 1, subPath, acc, allowed);
    }
}

function zae_listPresets(params) {
    try {
        var dir = params && params.path ? String(params.path) : "";
        if (!dir) return _result(false, "No folder given.");
        var folder = new Folder(dir);
        if (!folder.exists) return _result(false, "Folder not found: " + dir);

        var declared = _readCategories(folder);   // null when there is no manifest
        var manifestBroken = _categoriesCorrupt;  // file exists but wouldn't parse

        // Refresh only — see _pruneCategories for why this isn't automatic.
        var pruned = null;
        if (params && params.prune && declared !== null) {
            pruned = _pruneCategories(folder, declared);
            if (pruned) declared = pruned.categories;
        }

        var acc = { presets: [], truncated: false, folders: [] };
        _walkPresets(folder, 0, "", acc, declared);

        acc.presets.sort(function (a, b) {
            if (a.folder !== b.folder) return a.folder < b.folder ? -1 : 1;
            var an = a.name.toLowerCase(), bn = b.name.toLowerCase();
            return an < bn ? -1 : (an > bn ? 1 : 0);   // 0 on ties: a consistent comparator
        });

        var withPreview = 0;
        for (var i = 0; i < acc.presets.length; i++) if (acc.presets[i].preview) withPreview++;

        var msg = acc.presets.length + " preset" + (acc.presets.length === 1 ? "" : "s");
        if (pruned) {
            msg += " (dropped " + pruned.removed.length + " missing categor"
                 + (pruned.removed.length === 1 ? "y" : "ies") + " from categories.json)";
        }
        if (manifestBroken) {
            msg += "; categories.json exists but could not be read (invalid JSON?); "
                 + "showing all folders until it's fixed";
        }

        return _result(true, msg, {
            path: folder.fsName,
            presets: acc.presets,
            withPreview: withPreview,
            truncated: acc.truncated,
            manifestBroken: manifestBroken,
            // Names removed from the manifest by this scan, so the panel can say
            // what changed on a file the whole team shares.
            removedCategories: pruned ? pruned.removed : [],
            // Declared categories drive the sidebar list, so an empty category
            // still shows and can be filled. null = no manifest yet.
            categories: declared,
            hasManifest: declared !== null,
            // Every subfolder the walk actually visited, whether or not it held
            // anything — subcategories are discovered rather than declared, so
            // this is the only record of an empty one existing at all.
            folders: acc.folders
        });
    } catch (e) {
        return _result(false, "Exception: " + e.toString());
    }
}

// Apply a .ffx to whatever is selected in the active comp.
// Depth-first walk of a layer's property tree, visiting only leaf properties.
// The key is an index+matchName path, which is stable enough to tell "this
// property existed before" from "the preset created it".
function _walkProps(group, path, visit, depth) {
    if (!group || depth > 8) return;
    var n = 0;
    try { n = group.numProperties; } catch (e) { return; }

    for (var i = 1; i <= n; i++) {
        var p = null;
        try { p = group.property(i); } catch (e2) { continue; }
        if (!p) continue;

        var key = path + "/" + i + ":" + (p.matchName || p.name || "");
        var t = null;
        try { t = p.propertyType; } catch (e3) {}

        if (t === PropertyType.PROPERTY) visit(p, key);
        else _walkProps(p, key, visit, depth + 1);
    }
}

// Keyframe values are numbers or arrays depending on the property.
function _sameKeyValue(a, b) {
    if (a === b) return true;
    if (a === null || b === null || a === undefined || b === undefined) return false;

    if (typeof a === "number" && typeof b === "number") return Math.abs(a - b) < 1e-6;

    if (a.length !== undefined && b.length !== undefined) {
        if (a.length !== b.length) return false;
        for (var i = 0; i < a.length; i++) {
            if (Math.abs(a[i] - b[i]) > 1e-6) return false;
        }
        return true;
    }
    return false;   // Shape / TextDocument etc. — not comparable, treat as different
}

// Keep only the ENTRANCE segment of the keyframes a preset created.
//
// Many presets animate in AND out; "Apply In" should leave just the entrance so
// the exit can be timed separately (or added with Apply Out).
//
// Finding the split by value rather than by count:
//   1. An in/out preset SETTLES — two consecutive keyframes hold the same value
//      — and the exit starts after that hold. Cut at the start of the hold.
//   2. Otherwise, a preset that ends exactly where it started is symmetric, so
//      the first half is the entrance.
//   3. Neither pattern means there is no evidence of an exit, so nothing is
//      removed. Two keyframes is a single move and is always left alone.
function _trimToIn(p) {
    var n = 0;
    try { n = p.numKeys; } catch (e) { return 0; }
    if (n < 3) return 0;

    var cut = 0, i;
    for (i = 1; i < n; i++) {
        if (_sameKeyValue(p.keyValue(i), p.keyValue(i + 1))) { cut = i; break; }
    }
    if (!cut && _sameKeyValue(p.keyValue(1), p.keyValue(n))) cut = Math.ceil(n / 2);
    if (!cut || cut >= n) return 0;

    // Back to front, so the indices of the keys still to remove don't shift.
    var removed = 0;
    for (i = n; i > cut; i--) {
        try { p.removeKey(i); removed++; } catch (e2) {}
    }
    return removed;
}

// Time-Reverse Keyframes acts on the comp's SELECTED keyframes, so anything
// already selected elsewhere would be reversed too.
function _deselectAllKeys(comp) {
    for (var L = 1; L <= comp.numLayers; L++) {
        _walkProps(comp.layer(L), "L" + L, function (p) {
            var sel;
            try { sel = p.selectedKeys; } catch (e) { return; }
            for (var s = 0; s < sel.length; s++) {
                try { p.setSelectedAtKey(sel[s], false); } catch (e2) {}
            }
        }, 0);
    }
}

// Expressions travel inside a .ffx the same way keyframes do — nothing in this
// panel writes or strips them. But an expression can arrive in one of three
// states, and two of them are indistinguishable from "it was never applied":
//
//   live      — applied and evaluating
//   disabled  — AE switched it off, usually because it errored the moment it
//               landed; the property sits at its static value
//   erroring  — enabled but throwing, so the property holds its last good
//               value and AE flags the layer with a yellow warning
//
// The usual cause is a reference the destination cannot resolve — a preset
// written against thisComp.layer("Null 1") applied in a comp that has no such
// layer — or an expression-engine mismatch between the project the preset was
// authored in and this one (File ▸ Project Settings ▸ Expressions).
//
// So: re-enable what can be re-enabled, and REPORT the rest by name. A silent
// no-op becomes a message that says which property failed and why.
//
// `repair` is false for a read-only audit (the save path, which runs outside
// any undo group and must not mutate the layer).
function _auditExpressions(layers, repair) {
    var out = { total: 0, reenabled: 0, broken: 0, errors: [] };
    for (var i = 0; i < layers.length; i++) {
        _walkProps(layers[i], "L" + i, function (p) {
            var expr = "";
            // Properties that cannot hold an expression throw on read.
            try { expr = p.expression || ""; } catch (e) { return; }
            if (!expr) return;
            out.total++;

            var on = true;
            try { on = p.expressionEnabled; } catch (e2) {}
            if (!on && repair) {
                try { p.expressionEnabled = true; } catch (e3) {}
                try { on = p.expressionEnabled; } catch (e4) { on = false; }
                if (on) out.reenabled++;
            }

            var err = "";
            try { err = p.expressionError || ""; } catch (e5) {}
            if (err) {
                out.broken++;
                // Two is enough to see the pattern without burying the message.
                if (out.errors.length < 2) {
                    out.errors.push(String(p.name || "property") + ": "
                                  + String(err).replace(/[\r\n]+/g, " "));
                }
            }
        }, 0);
    }
    return out;
}

function _expressionEngine() {
    var eng = "";
    try { eng = app.project.expressionEngine || ""; } catch (e) {}
    return eng;
}

// ═══════════════════════════════════════════════════════════════
//  .zfx — ZeusPack preset format
// ═══════════════════════════════════════════════════════════════
// A SUPERSET of .ffx, not a replacement. The file is JSON, and it embeds
// After Effects' own animation-preset bytes verbatim (base64) alongside a
// structured layer of everything AE's format has no room for.
//
// Embedding rather than reimplementing is the whole point. applyPreset() is
// doing an enormous amount of work that cannot be reproduced from script:
// effect instances and their parameters — including PropertyValueType
// .CUSTOM_VALUE blobs (Gradient Ramp's ramp data, Curves, most custom-UI
// effect params) that ExtendScript can neither read nor write — plus keyframe
// interpolation types, temporal ease (speed + influence, per dimension),
// spatial tangents, roving and hold keys, masks, text documents and layer
// styles. A hand-rolled JSON format would silently drop exactly those.
//
// So .zfx keeps AE's payload intact and adds, on top:
//   * expressions captured per property, addressed by matchName chain
//   * the expression engine they were authored against
//   * the external references each expression makes, so they can be reported
//     (and later remapped) instead of silently erroring on apply
//   * provenance: source comp/layer, AE version, timestamp
//
// Apply = decode the payload → applyPreset() → restore expressions on top.
// Worst case it behaves exactly like the .ffx it contains.
var _ZFX_EXT     = "zfx";
var _ZFX_FORMAT  = "zeuspack-preset";
var _ZFX_VERSION = 1;

var _B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

function _b64encode(bin) {
    var out = "", i = 0, n = bin.length, c1, c2, c3, e3, e4;
    while (i < n) {
        c1 = bin.charCodeAt(i++) & 0xff;
        c2 = i < n ? (bin.charCodeAt(i++) & 0xff) : -1;
        c3 = i < n ? (bin.charCodeAt(i++) & 0xff) : -1;
        e3 = (c2 < 0) ? 64 : (((c2 & 15) << 2) | (c3 < 0 ? 0 : (c3 >> 6)));
        e4 = (c3 < 0) ? 64 : (c3 & 63);
        out += _B64.charAt(c1 >> 2)
             + _B64.charAt(((c1 & 3) << 4) | (c2 < 0 ? 0 : (c2 >> 4)))
             + (e3 === 64 ? "=" : _B64.charAt(e3))
             + (e4 === 64 ? "=" : _B64.charAt(e4));
    }
    return out;
}

// Padding and any stray whitespace/newlines are stripped up front, so the
// decode is driven purely by how many characters are actually left — no
// indexOf("") === 0 trap on a short final group.
function _b64decode(str) {
    str = String(str).replace(/[^A-Za-z0-9\+\/]/g, "");
    var out = "", i = 0, n = str.length, d1, d2, d3, d4;
    while (i + 1 < n) {
        d1 = _B64.indexOf(str.charAt(i++));
        d2 = _B64.indexOf(str.charAt(i++));
        out += String.fromCharCode(((d1 << 2) | (d2 >> 4)) & 0xff);
        if (i < n) {
            d3 = _B64.indexOf(str.charAt(i++));
            out += String.fromCharCode((((d2 & 15) << 4) | (d3 >> 2)) & 0xff);
            if (i < n) {
                d4 = _B64.indexOf(str.charAt(i++));
                out += String.fromCharCode((((d3 & 3) << 6) | d4) & 0xff);
            }
        }
    }
    return out;
}

function _readBinary(file) {
    var s = null;
    try {
        file.encoding = "BINARY";
        if (!file.open("r")) return null;
        s = file.read();
        file.close();
    } catch (e) { try { file.close(); } catch (e2) {} return null; }
    return s;
}

function _writeBinary(file, bin) {
    try {
        file.encoding = "BINARY";
        if (!file.open("w")) return false;
        file.write(bin);
        file.close();
        return true;
    } catch (e) { try { file.close(); } catch (e2) {} return false; }
}

function _readText(file) {
    var txt = null;
    try {
        file.encoding = "UTF-8";
        if (!file.open("r")) return null;
        txt = file.read();
        file.close();
    } catch (e) { try { file.close(); } catch (e2) {} return null; }
    return txt;
}

function _writeText(file, txt) {
    try {
        file.encoding = "UTF-8";
        if (!file.open("w")) return false;
        file.write(txt);
        file.close();
        return true;
    } catch (e) { try { file.close(); } catch (e2) {} return false; }
}

// Crash-safe replace: write a sibling temp, move the original aside, swap the
// temp in, then drop the backup. There is no moment where the destination is
// truncated in place, so an interruption leaves either the old file intact or a
// recoverable .zpkbak — important for .zfx files that carry the whole .ffx
// payload, which a half-finished write would destroy.
function _writeTextAtomic(orig, txt) {
    try {
        var origPath = orig.fsName;
        var destName = new File(origPath).name;      // name portion, same folder
        var tmp = new File(origPath + ".zpktmp");
        var bak = new File(origPath + ".zpkbak");

        try { if (tmp.exists) tmp.remove(); } catch (eT) {}
        if (!_writeText(tmp, txt)) { try { tmp.remove(); } catch (e0) {} return false; }
        var okLen = true; try { okLen = tmp.length > 0; } catch (eL) {}
        if (!okLen) { try { tmp.remove(); } catch (e1) {} return false; }

        var hadOrig = false; try { hadOrig = orig.exists; } catch (eE) {}
        if (hadOrig) {
            try { if (bak.exists) bak.remove(); } catch (eB) {}
            if (!new File(origPath).rename(bak.name)) { try { tmp.remove(); } catch (e2) {} return false; }
        }
        if (!tmp.rename(destName)) {                  // origPath is free now
            if (hadOrig) { try { new File(bak.fsName).rename(destName); } catch (eR) {} }
            try { tmp.remove(); } catch (e3) {}
            return false;
        }
        if (hadOrig) { try { bak.remove(); } catch (e4) {} }
        return true;
    } catch (e) { return false; }
}

// Walk to leaf properties, tracking BOTH addressing schemes as we go.
//
// matchName chain ("ADBE Transform Group" → "ADBE Position") is the stable
// one: it survives being applied to a different layer, and is locale-proof
// where display names are not. The numeric index chain rides along purely as
// a fallback for properties whose matchName lookup fails (duplicate effect
// instances resolve to the first match by matchName alone).
function _walkExprProps(group, chain, idxChain, visit, depth) {
    if (!group || depth > 8) return;
    var n = 0;
    try { n = group.numProperties; } catch (e) { return; }

    for (var i = 1; i <= n; i++) {
        var p = null;
        try { p = group.property(i); } catch (e2) { continue; }
        if (!p) continue;

        var mn = "";
        try { mn = p.matchName || ""; } catch (e3) {}

        var c2 = chain.concat([mn]);
        var i2 = idxChain.concat([i]);

        var t = null;
        try { t = p.propertyType; } catch (e4) {}

        if (t === PropertyType.PROPERTY) visit(p, c2, i2);
        else _walkExprProps(p, c2, i2, visit, depth + 1);
    }
}

// matchName chain first, index chain as the fallback. Returns null when
// neither resolves — the destination layer simply has no such property (a
// shape-layer preset dropped on a solid, say).
function _resolveByChain(layer, chain, idxChain) {
    var cur, i, next;

    if (chain && chain.length) {
        cur = layer;
        for (i = 0; i < chain.length; i++) {
            next = null;
            try { next = cur.property(chain[i]); } catch (e) { next = null; }
            if (!next) { cur = null; break; }
            cur = next;
        }
        if (cur) return cur;
    }

    if (idxChain && idxChain.length) {
        cur = layer;
        for (i = 0; i < idxChain.length; i++) {
            try { cur = cur.property(idxChain[i]); } catch (e2) { return null; }
            if (!cur) return null;
        }
        return cur;
    }
    return null;
}

// External things an expression reaches for. Recorded at save time so apply
// can say "this preset wants a layer called 'Null 1'" instead of leaving the
// user to decode AE's own error text.
function _expressionRefs(expr) {
    var refs = [], seen = {}, m;
    var patterns = [
        /thisComp\s*\.\s*layer\s*\(\s*["']([^"']+)["']\s*\)/g,
        /comp\s*\(\s*["']([^"']+)["']\s*\)/g,
        /footage\s*\(\s*["']([^"']+)["']\s*\)/g
    ];
    for (var i = 0; i < patterns.length; i++) {
        var re = patterns[i];
        re.lastIndex = 0;
        while ((m = re.exec(String(expr))) !== null) {
            var key = i + ":" + m[1];
            if (seen[key]) continue;
            seen[key] = true;
            refs.push({ kind: (i === 0 ? "layer" : i === 1 ? "comp" : "footage"), name: m[1] });
        }
    }
    return refs;
}

// Every expression on the given layers, addressed for replay elsewhere.
function _captureExpressions(layers) {
    var out = [];
    for (var i = 0; i < layers.length; i++) {
        _walkExprProps(layers[i], [], [], function (p, chain, idxChain) {
            var expr = "";
            try { expr = p.expression || ""; } catch (e) { return; }
            if (!expr) return;

            var on = true;
            try { on = p.expressionEnabled; } catch (e2) {}

            out.push({
                layer:      i,
                name:       String(p.name || ""),
                path:       chain,
                index:      idxChain,
                enabled:    !!on,
                expression: expr,
                refs:       _expressionRefs(expr)
            });
        }, 0);
    }
    return out;
}

// Put the captured expressions back after applyPreset() has run.
//
// Set unconditionally rather than only where one is missing: the embedded
// .ffx may well carry the expression too, in which case this is a harmless
// rewrite of identical text, and where it did NOT survive this is the whole
// point of the format.
//
// RELIES ON A SINGLE-LAYER CAPTURE. Records are addressed by matchName chain
// only, so two source layers produce indistinguishable records for the same
// property and the broadcast below would apply them on top of each other.
// zae_savePresetPlus refuses a multi-layer selection precisely so that cannot
// happen; `skipLayer` is the escape hatch for .zfx files written before it did.
function _restoreExpressions(layers, list, skipLayer) {
    var out = { restored: 0, missing: 0, failed: 0, unresolved: [] };
    if (!list || !list.length) return out;

    for (var i = 0; i < list.length; i++) {
        var rec = list[i];
        if (!rec || !rec.expression) continue;
        // Legacy multi-layer file: keep the first source layer's records and
        // drop the rest, rather than letting them overwrite each other.
        if (skipLayer && Number(rec.layer || 0) !== 0) continue;

        // One layer in, any number out: replay every record onto every selected
        // layer, so a preset saved from one layer applies to a whole selection.
        for (var L = 0; L < layers.length; L++) {
            var p = _resolveByChain(layers[L], rec.path, rec.index);
            if (!p) {
                out.missing++;
                if (out.unresolved.length < 3) {
                    out.unresolved.push(String(rec.name || (rec.path || []).join(" ▸ ")));
                }
                continue;
            }
            var can = true;
            try { can = p.canSetExpression; } catch (e) {}
            if (!can) { out.missing++; continue; }

            try {
                p.expression = String(rec.expression);
                if (rec.enabled === false) {
                    try { p.expressionEnabled = false; } catch (eD) {}
                }
                out.restored++;
            } catch (e2) { out.failed++; }
        }
    }
    return out;
}

// Apply an animation preset to the selected layer(s).
//
// params.reverse — "Apply Out": run the preset, then time-reverse the keyframes
// it created, turning an in-animation into its out-animation.
//
// The reversal uses AE's own Keyframe Assistant rather than rewriting keys by
// hand: doing it manually means reconstructing temporal easing, spatial
// tangents and hold keys, and getting any of that subtly wrong is worse than
// not offering the feature.
//
// Only properties the preset itself animated are reversed. Properties that
// already had keyframes are left alone — reversing a layer's pre-existing
// animation because a preset happened to be dropped on it would be surprising.
// Shared by both entry points: .ffx applies the file directly, .zfx decodes
// its embedded payload to a temp file and hands it here, then restores its
// expressions through `opts.onApplied`. Everything after applyPreset() — the
// trim, the reversal, the expression audit — is identical for both, so it
// lives here once.
//
// Returns a plain object; the callers own the messaging.
function _applyPresetCore(comp, layers, f, opts) {
    opts = opts || {};
    var reverse = !!opts.reverse;
    var i;

    // Snapshot key counts so the newly-animated properties can be told apart
    // from animation the layer already had.
    var before = {};
    for (i = 0; i < layers.length; i++) {
        _walkProps(layers[i], "L" + i, function (p, key) {
            var n = 0;
            try { n = p.numKeys; } catch (e) {}
            before[key] = n;
        }, 0);
    }

    // Effect-stack depth per layer before apply: the preset's effects append to
    // the tail, so this marks where they start for the name restore below.
    var effBefore = [];
    if (opts.effectNames && opts.effectNames.length) {
        for (i = 0; i < layers.length; i++) {
            var cnt = 0, par = null;
            try { par = layers[i].property("ADBE Effect Parade"); } catch (eP) {}
            if (par) { try { cnt = par.numProperties; } catch (eN) {} }
            effBefore[i] = cnt;
        }
    }

    var applied = 0;
    for (i = 0; i < layers.length; i++) {
        try { layers[i].applyPreset(f); applied++; } catch (e2) {}
    }
    if (!applied) return { applied: 0 };

    // Put back the custom effect names AE's .ffx dropped (.zfx only — the .ffx
    // path passes no list). Cheap and safe: if AE already kept a name this
    // rewrites the same string. effectDiag captures the first layer's result so
    // the caller can report why a rename did or did not land.
    var renamedEffects = 0, effectDiag = null;
    if (opts.effectNames && opts.effectNames.length) {
        for (i = 0; i < layers.length; i++) {
            var rn = _restoreEffectNames(layers[i], effBefore[i] || 0, opts.effectNames);
            renamedEffects += rn.renamed;
            if (i === 0) effectDiag = rn;
        }
    }

    // .zfx restores its expressions here — before the trim, so the audit at
    // the end judges them against the final keyframe state.
    var restored = null;
    if (typeof opts.onApplied === "function") restored = opts.onApplied(layers);

    var fresh = [];
        for (i = 0; i < layers.length; i++) {
            _walkProps(layers[i], "L" + i, function (p, key) {
                var had = before.hasOwnProperty(key) ? before[key] : -1;
                var now = 0;
                try { now = p.numKeys; } catch (e) {}
                // had <= 0 covers both "property is new" and "existed but was
                // static". Two keys minimum — one has nothing to trim or reverse.
                if (had <= 0 && now > 1) fresh.push(p);
            }, 0);
        }

    // Drop the exit half BEFORE any reversal, so Apply Out reverses the
    // entrance rather than flipping an in+out pair back on itself.
    var trimmedKeys = 0, trimmedProps = 0;
    if (opts.trim !== false) {
        for (i = 0; i < fresh.length; i++) {
            var t = _trimToIn(fresh[i]);
            if (t) { trimmedKeys += t; trimmedProps++; }
        }
    }

    var reversedProps = 0, cmdId = 0;
    if (reverse && fresh.length) {
        _deselectAllKeys(comp);
        for (i = 0; i < fresh.length; i++) {
            var p = fresh[i];
            for (var k = 1; k <= p.numKeys; k++) {
                try { p.setSelectedAtKey(k, true); } catch (e3) {}
            }
            reversedProps++;
        }

        // Keyframe Assistant commands read the front-most comp viewer.
        try { comp.openInViewer(); } catch (e4) {}

        var names = ["Time-Reverse Keyframes", "Time Reverse Keyframes"];
        for (i = 0; i < names.length && !cmdId; i++) {
            try { cmdId = app.findMenuCommandId(names[i]); } catch (e5) {}
        }
        if (cmdId) { try { app.executeCommand(cmdId); } catch (e6) { cmdId = 0; } }
    }

    // After everything has settled — an expression that errors does so
    // against the final keyframe state, not the state mid-trim.
    var expr = _auditExpressions(layers, true);

    return {
        applied: applied, fresh: fresh.length,
        trimmedProps: trimmedProps, trimmedKeys: trimmedKeys,
        reversedProps: reversedProps, cmdId: cmdId,
        renamedEffects: renamedEffects, effectDiag: effectDiag,
        expr: expr, restored: restored
    };
}

// Message fragment shared by both apply paths.
function _applyMsgTail(r, reverse) {
    var msg = "";
    if (r.trimmedProps) {
        msg += ", dropped the exit from " + r.trimmedProps + " propert"
             + (r.trimmedProps === 1 ? "y" : "ies")
             + " (" + r.trimmedKeys + " keyframe" + (r.trimmedKeys === 1 ? "" : "s") + ")";
    }
    if (r.expr && r.expr.total) {
        msg += ", " + r.expr.total + " expression" + (r.expr.total === 1 ? "" : "s");
        if (r.expr.reenabled) msg += " (" + r.expr.reenabled + " re-enabled)";
        if (r.expr.broken) {
            msg += ", " + r.expr.broken + " erroring [engine: "
                 + (_expressionEngine() || "unknown") + "] " + r.expr.errors.join("; ");
        }
    }
    if (reverse) {
        if (!r.reversedProps)  msg += " (no keyframes to reverse, static preset)";
        else if (!r.cmdId)     msg += " (but Time-Reverse Keyframes was not found on this AE version)";
        else                   msg += ", reversed " + r.reversedProps + " animated propert"
                                    + (r.reversedProps === 1 ? "y" : "ies");
    }
    return msg;
}

function zae_applyPreset(params) {
    try {
        var path = params && params.path ? String(params.path) : "";
        if (!path) return _result(false, "No preset path given.");
        var f = new File(path);
        if (!f.exists) return _result(false, "Preset not found: " + path);

        // A .zfx dropped on this entry point routes itself — the panel may be
        // an older build that only knows the one call.
        if (_extOf(_baseName(f)) === _ZFX_EXT) return zae_applyPresetPlus(params);

        var reverse = !!(params && params.reverse);

        var comp = app.project ? app.project.activeItem : null;
        if (!(comp instanceof CompItem)) return _result(false, "Open a composition first.");

        var layers = comp.selectedLayers;
        if (!layers || !layers.length) return _result(false, "Select at least one layer.");

        app.beginUndoGroup(reverse ? "ZeusPack: Apply Preset (out)" : "ZeusPack: Apply Preset (in)");
        var r = _applyPresetCore(comp, layers, f, {
            reverse: reverse, trim: params.trim !== false
        });
        app.endUndoGroup();

        if (!r.applied) return _result(false, "Could not apply to the selected layer(s).");

        var applied = r.applied;
        var expr = r.expr;
        var msg = "Applied to " + applied + " layer" + (applied === 1 ? "" : "s")
                + _applyMsgTail(r, reverse);
        var reversedProps = r.reversedProps, cmdId = r.cmdId,
            trimmedProps = r.trimmedProps, trimmedKeys = r.trimmedKeys;

        return _result(reverse ? (!reversedProps || !!cmdId) : true, msg, {
            applied: applied, comp: comp.name,
            trimmedProps: trimmedProps, trimmedKeys: trimmedKeys,
            reversed: reversedProps, reverseApplied: !!cmdId,
            expressions: expr.total, expressionsReenabled: expr.reenabled,
            expressionsBroken: expr.broken, expressionErrors: expr.errors,
            expressionEngine: _expressionEngine()
        });
    } catch (e) {
        try { app.endUndoGroup(); } catch (e7) {}
        return _result(false, "Exception: " + e.toString());
    }
}

// ── Property walk with occurrence-aware addressing ───────────────────────────
// Records where each property sits as a matchName chain. Occurrence rides along
// because matchName alone is ambiguous the moment a layer carries two of the
// same effect — property("ADBE Gaussian Blur 2") always returns the first one.
//
// `ancestorSel` propagates timeline selection down, so selecting an effect
// group counts as selecting everything inside it.
function _walkNative(group, segs, ancestorSel, visit, depth) {
    if (!group || depth > 8) return;
    var n = 0;
    try { n = group.numProperties; } catch (e) { return; }

    var occ = {};
    for (var i = 1; i <= n; i++) {
        var p = null;
        try { p = group.property(i); } catch (e2) { continue; }
        if (!p) continue;

        var mn = "";
        try { mn = p.matchName || ""; } catch (e3) {}
        occ[mn] = (occ[mn] || 0) + 1;

        var s2 = segs.concat([{ mn: mn, occ: occ[mn] }]);

        var sel = ancestorSel;
        if (!sel) { try { sel = !!p.selected; } catch (e4) { sel = false; } }

        var t = null;
        try { t = p.propertyType; } catch (e5) {}

        if (t === PropertyType.PROPERTY) visit(p, s2, sel);
        else _walkNative(p, s2, sel, visit, depth + 1);
    }
}


// ── Dropdown Menu Control items ──────────────────────────────────────────────
// RECORDED AS METADATA ONLY — never replayed on apply.
//
// A Dropdown Menu Control keeps its item list as part of the effect rather than
// as a property value, and AE's own preset format carries it. So applyPreset()
// already restores the list correctly, with the effects' custom names intact,
// and there is nothing for this panel to put back.
//
// Writing the list back with setPropertyParameters() is actively harmful: it
// does not edit the dropdown in place, it rebuilds the effect, and the rebuilt
// effect loses the name the user gave it. Two dropdowns named "Cursor Default"
// and "Cursor Hover" returned as "Cursor Hover" and "Cursor Hover 2" — AE
// uniquing a lost name — which broke every expression referencing them. Two
// Glow effects survived the same round trip untouched, because no dropdown code
// ran on them. That contrast is what identified the cause.
//
// Reading is kept because it costs nothing and makes the saved file
// self-describing. It is a PROBE: setPropertyParameters() writes the list
// (AE 17.0.1+) but no getter has ever been documented, so when nothing answers
// only the item COUNT is recorded, which maxValue does report.
function _dropdownItems(p) {
    var out = { names: null, count: 0 };
    try {
        var mx = Number(p.maxValue);
        if (mx > 0) out.count = Math.round(mx);
    } catch (e) {}

    var tries = ["getPropertyParameters", "propertyParameters", "dropdownItems"];
    for (var i = 0; i < tries.length; i++) {
        var k = tries[i];
        try {
            var v = (typeof p[k] === "function") ? p[k]() : p[k];
            if (v && v.length) {
                var names = [];
                for (var j = 0; j < v.length; j++) names.push(String(v[j]));
                out.names = names;
                if (!out.count) out.count = names.length;
                return out;
            }
        } catch (e2) {}
    }
    return out;
}

// What the preset visibly CONTAINS, for the browser's card tooltip.
//
// This has to be recorded at save time or it cannot be known at all: the .zfx
// carries AE's preset as opaque base64, and nothing in ExtendScript can
// enumerate the effects or animated properties back out of those bytes. Older
// .zfx files therefore have no `contents` block, and the panel says so rather
// than reporting zero.
//
// Names only, and capped: this rides inside every preset file, so it must stay
// small. The counts are exact even when the name lists are truncated.
var _MAX_LISTED = 24;

function _captureContents(layer) {
    var out = { effects: [], effectCount: 0, animated: [], animatedCount: 0 };

    var par = null;
    try { par = layer.property("ADBE Effect Parade"); } catch (e) { par = null; }
    if (par) {
        var n = 0;
        try { n = par.numProperties; } catch (e2) { n = 0; }
        out.effectCount = n;
        for (var i = 1; i <= n && out.effects.length < _MAX_LISTED; i++) {
            // The user's own name for the instance, not the matchName: two
            // dropdowns called "Cursor Default" and "Cursor Hover" are the
            // thing worth seeing, and they share a matchName.
            try { out.effects.push(String(par.property(i).name || "")); } catch (e3) {}
        }
    }

    // Animated = carries keyframes. A static value that the preset also stores
    // is not worth listing; what someone wants to know before applying is what
    // will MOVE.
    _walkExprProps(layer, [], [], function (pr) {
        var k = 0;
        try { k = pr.numKeys; } catch (e4) { return; }
        if (!k) return;
        out.animatedCount++;
        if (out.animated.length < _MAX_LISTED) {
            try { out.animated.push(String(pr.name || "")); } catch (e5) {}
        }
    }, 0);

    return out;
}

// Custom (renamed) effect names, in Effect Parade order, so they can be put
// back after applyPreset() — AE's .ffx does NOT carry an effect instance's
// renamed name (a Slider renamed "Base Scale" applies back as "Slider Control").
// Unlike _captureContents (display-only, name-only, capped), this rides the
// apply path and pairs each name with its matchName so restore can verify it is
// renaming the right effect.
function _captureEffectNames(layer) {
    var out = [], par = null;
    try { par = layer.property("ADBE Effect Parade"); } catch (e) { return out; }
    if (!par) return out;
    var n = 0; try { n = par.numProperties; } catch (e2) { return out; }
    for (var i = 1; i <= n; i++) {
        var ef = null; try { ef = par.property(i); } catch (e3) { continue; }
        if (!ef) continue;
        var mn = "", nm = "";
        try { mn = String(ef.matchName || ""); } catch (e4) {}
        try { nm = String(ef.name || ""); } catch (e5) {}
        out.push({ mn: mn, name: nm });
    }
    return out;
}

// After applyPreset() has appended the preset's effects to a layer, restore the
// custom names AE dropped. The preset's effects are the appended tail (indices
// beforeCount+1 .. now). Two passes so it tolerates the applied order or count
// drifting from the captured list:
//   1. positional — captured[j] onto tail[j] when their matchNames agree;
//   2. by matchName — any captured name not yet placed goes to the first unused
//      tail effect of the same type.
// The matchName check throughout means a slot is skipped, never mis-renamed.
// Returns { renamed, added, tailMN } — tailMN is the applied tail's matchNames,
// for diagnostics when nothing matches.
function _restoreEffectNames(layer, beforeCount, list) {
    var res = { renamed: 0, added: 0, tailMN: [] };
    if (!list || !list.length) return res;
    var par = null;
    try { par = layer.property("ADBE Effect Parade"); } catch (e) { return res; }
    if (!par) return res;
    var n = 0; try { n = par.numProperties; } catch (e2) { return res; }
    var added = n - beforeCount;
    res.added = added;
    if (added <= 0) return res;

    var tail = [];
    for (var k = beforeCount + 1; k <= n; k++) {
        var ef = null; try { ef = par.property(k); } catch (e3) { ef = null; }
        tail.push(ef);
        var tmn = ""; try { tmn = ef ? String(ef.matchName || "") : ""; } catch (e4) {}
        res.tailMN.push(tmn);
    }

    function mnOf(ef) { try { return String(ef.matchName || ""); } catch (e) { return ""; } }
    function setName(ef, nm) {
        try { if (String(ef.name) !== String(nm)) { ef.name = String(nm); return true; } } catch (e) {}
        return false;
    }

    var usedTail = {}, placedList = {}, j, t;
    // Pass 1: positional, matchName-checked.
    for (j = 0; j < list.length && j < tail.length; j++) {
        if (!tail[j]) continue;
        if (list[j].mn && mnOf(tail[j]) === list[j].mn) {
            if (setName(tail[j], list[j].name)) res.renamed++;
            usedTail[j] = true; placedList[j] = true;
        }
    }
    // Pass 2: match remaining captured names to any unused tail slot by type.
    for (j = 0; j < list.length; j++) {
        if (placedList[j]) continue;
        for (t = 0; t < tail.length; t++) {
            if (usedTail[t] || !tail[t]) continue;
            if (list[j].mn && mnOf(tail[t]) === list[j].mn) {
                if (setName(tail[t], list[j].name)) res.renamed++;
                usedTail[t] = true; placedList[j] = true;
                break;
            }
        }
    }
    return res;
}

// Join a captured effectNames list's matchNames, for the apply diagnostic.
function _effectNameMNs(list) {
    var out = [];
    for (var i = 0; i < (list ? list.length : 0); i++) out.push(String(list[i].mn || "?"));
    return out.join(", ");
}

function _captureDropdowns(layer) {
    var out = [];
    _walkNative(layer, [], false, function (p, segs) {
        var isDrop = false;
        try { isDrop = !!p.isDropdownEffect; } catch (e) { return; }
        if (!isDrop) return;

        var d = _dropdownItems(p);
        var nm = "", val = 0;
        try { nm = String(p.name || ""); } catch (e2) {}
        try { val = Number(p.value) || 0; } catch (e3) {}
        out.push({ path: segs, name: nm, names: d.names, count: d.count, value: val });
    }, 0);
    return out;
}

function _nowIso() {
    var d = new Date();
    function p(n) { var s = String(n); return s.length < 2 ? "0" + s : s; }
    return d.getFullYear() + "-" + p(d.getMonth() + 1) + "-" + p(d.getDate())
         + "T" + p(d.getHours()) + ":" + p(d.getMinutes()) + ":" + p(d.getSeconds());
}

function _layerNames(layers) {
    var out = [];
    for (var i = 0; i < layers.length; i++) {
        try { out.push(String(layers[i].name)); } catch (e) {}
    }
    return out;
}

// Layers an expression reaches for that this comp does not have. THE reason a
// restored expression still errors, and something no storage format can fix on
// its own — the reference has to resolve against the destination.
function _missingRefs(comp, exprs) {
    var missing = [], seen = {};
    if (!exprs) return missing;
    for (var i = 0; i < exprs.length; i++) {
        // ffx-payload records carry `refs` from capture time; native-payload
        // records are plain properties, so derive them from the text.
        var refs = exprs[i].refs;
        if (!refs) refs = exprs[i].expression ? _expressionRefs(exprs[i].expression) : [];
        for (var j = 0; j < refs.length; j++) {
            if (refs[j].kind !== "layer") continue;
            var nm = String(refs[j].name);
            if (seen[nm]) continue;
            seen[nm] = true;
            var found = false;
            try { found = !!comp.layer(nm); } catch (e) { found = false; }
            if (!found) missing.push(nm);
        }
    }
    return missing;
}

// Run AE's own Save Animation Preset dialog and report which .ffx appeared.
//
// Shared by both save commands: the legacy one moves that file into the
// category, the .zfx one swallows its bytes. Neither can choose the
// destination — the command takes no arguments — so both snapshot every .ffx
// in reach, fire the modal, and diff.
function _runSavePresetDialog(root, target) {
    var cmdId = 0;
    var names = ["Save Animation Preset...", "Save Animation Preset…", "Save Animation Preset"];
    for (var i = 0; i < names.length && !cmdId; i++) {
        try { cmdId = app.findMenuCommandId(names[i]); } catch (e) {}
    }
    if (!cmdId) {
        return { ok: false, message: "Could not find the Save Animation Preset menu command on this AE version." };
    }

    // Watch the target, the preset root and the user's own presets folder —
    // between them they cover where the dialog is likely to be pointing.
    var watched = [target, new Folder(root)];
    var userRoots = _findUserPresetFolders();
    for (var u = 0; u < userRoots.length; u++) watched.push(new Folder(userRoots[u].path));

    var before = {}, after = {}, w;
    for (w = 0; w < watched.length; w++) _collectFfx(watched[w], 0, before);

    // Anything AE writes during the modal is newer than this. A couple of
    // seconds of slack covers filesystems that store mtime at 1s or 2s
    // granularity (FAT/exFAT on a USB drive, some SMB shares).
    var t0 = (new Date()).getTime() - 2000;

    _withCurrentFolder(target, function () {
        app.executeCommand(cmdId);    // modal — returns once saved or cancelled
    });

    for (w = 0; w < watched.length; w++) _collectFfx(watched[w], 0, after);

    // Every .ffx that appeared or changed while the modal was open. Exactly one
    // is the normal case. More than one means something else wrote a preset
    // at the same time — on a shared root, a teammate's save — and "newest
    // wins" would then pack THEIR file into this .zfx and delete it as our own
    // scaffolding. Nothing tells the two apart, so refuse rather than guess.
    var changed = [], k;
    for (k in after) {
        if (!after.hasOwnProperty(k)) continue;
        var existed = before.hasOwnProperty(k);
        if (existed && after[k] === before[k]) continue;
        changed.push({ path: k, isNew: !existed });
    }
    if (changed.length > 1) return _ambiguousSave(changed);
    if (changed.length === 1) {
        return { ok: true, file: new File(changed[0].path), isNew: changed[0].isNew };
    }

    // ── Rescue sweep ─────────────────────────────────────────────────────────
    // The dialog was pointing somewhere the watch does not cover. Rather than
    // lose the file the user just saved, look for any .ffx written since the
    // modal opened, in the places a stray save realistically lands.
    //
    // isNew stays FALSE for anything found here: these folders were never
    // snapshotted, so "AE wrote this file" cannot be told from "AE overwrote
    // this file". The caller only deletes an .ffx it knows it created, so an
    // unprovable one is kept and reported instead of silently removed.
    var rescue = {}, rr = _rescueRoots();
    for (w = 0; w < rr.length; w++) _collectFfx(rr[w], 0, rescue, 2);

    var fresh = [];
    for (var k2 in rescue) {
        if (!rescue.hasOwnProperty(k2)) continue;
        if (rescue[k2] < t0) continue;                    // was already there
        fresh.push({ path: k2, isNew: false });
    }
    // Same rule as above: two candidates is a guess, not a rescue.
    if (fresh.length > 1) return _ambiguousSave(fresh);
    if (fresh.length === 1) {
        return { ok: true, file: new File(fresh[0].path), isNew: false, rescued: true };
    }

    var where = [];
    for (w = 0; w < watched.length; w++) { try { where.push(watched[w].fsName); } catch (eN) {} }
    for (w = 0; w < rr.length; w++) { try { where.push(rr[w].fsName); } catch (eN2) {} }
    return { ok: false, message: "No new preset found (cancelled, or saved outside the folders "
                               + "the panel can see). Looked in: " + where.join("; ") };
}

// The refusal for a save that cannot be attributed. Lists the files so the
// user can see which one is theirs; none of them is moved, packed or deleted.
function _ambiguousSave(list) {
    var names = [];
    for (var i = 0; i < list.length && i < 4; i++) {
        try { names.push(new File(list[i].path).fsName); } catch (e) { names.push(String(list[i].path)); }
    }
    if (list.length > 4) names.push("and " + (list.length - 4) + " more");
    return { ok: false, message: list.length + " presets were written while the save dialog was open "
        + "(someone else may be saving to the same folder), so the panel cannot tell which one is "
        + "yours. Nothing was filed or deleted. Save again, or file it by hand: " + names.join("; ") };
}

// ── Save the selection as a .zfx ─────────────────────────────────────────────
// AE's dialog still runs — it is the only way to get animation-preset bytes,
// and those bytes are what makes this format lossless. What is different is
// what happens either side of it: the expressions are captured from the live
// layer BEFORE the dialog (so they are recorded whether or not AE's own format
// keeps them), and the resulting .ffx is swallowed into the .zfx afterwards.
function zae_savePresetPlus(params) {
    try {
        var root     = params && params.root ? String(params.root) : "";
        var category = params && params.category ? String(params.category) : "";
        var keepFfx  = !!(params && params.keepFfx);
        if (!root) return _result(false, "No preset folder selected.");

        var target = _targetFolder(root, category);
        if (!target) return _result(false, "Could not open the target folder.");

        var comp = app.project ? app.project.activeItem : null;
        if (!(comp instanceof CompItem)) return _result(false, "Open a composition first.");
        var layers = comp.selectedLayers;
        if (!layers || !layers.length) {
            return _result(false, "Select a layer, or just the properties/effects you want saved.");
        }
        // ONE LAYER ONLY — this is what keeps the expression replay honest.
        //
        // An expression is addressed by its matchName chain, and that chain says
        // nothing about which layer it came from. Capture two layers and both
        // records land on the same path ("ADBE Transform Group" ▸ "ADBE
        // Position"), so on apply _restoreExpressions has no way to tell them
        // apart: every record is written to every target and the last one wins.
        // A wiggle() on layer A and a time*100 on layer B come back as time*100
        // on both, silently.
        //
        // Refusing here rather than disambiguating on apply is deliberate. The
        // broadcast IS the wanted behaviour for the normal case — one layer's
        // preset applied to several — so the only way to keep that while also
        // supporting a multi-layer capture is to carry a source-layer index and
        // switch on it, which then has to guess what "apply a 2-layer preset to
        // 3 layers" means. There is no good answer to that question, and .ffx
        // does not answer it either. One layer in, any number out.
        if (layers.length > 1) {
            return _result(false, "Select ONE layer (" + layers.length + " are selected). A "
                         + _ZFX_EXT.toUpperCase() + " captures expressions by property path, which "
                         + "cannot tell two layers' copies of the same property apart, so a "
                         + "multi-layer save would apply the wrong expressions on top of each "
                         + "other. Save each layer separately, or use Save Animation (.ffx).");
        }

        // Captured from the SOURCE layer, independent of what AE decides to put
        // in the .ffx. This is the whole reason the format exists.
        var exprs = _captureExpressions(layers);
        // Belt and braces: if AE's own preset carries the dropdown lists this is
        // a harmless rewrite of the same items, and if it does not, this is what
        // saves them.
        var drops = _captureDropdowns(layers[0]);
        // Read from the live layer, before AE's dialog runs.
        var contents = _captureContents(layers[0]);

        var narrowed = 0;
        try { narrowed = comp.selectedProperties ? comp.selectedProperties.length : 0; } catch (eSP) {}

        var dlg = _runSavePresetDialog(root, target);
        if (!dlg.ok) return _result(false, dlg.message);

        var src  = dlg.file;
        var base = _stripExt(_baseName(src));

        var bin = _readBinary(src);
        if (bin === null || !bin.length) {
            return _result(false, "Saved, but could not read the preset back: " + src.fsName);
        }

        var zfx = new File(target.fsName + "/" + base + "." + _ZFX_EXT);
        if (zfx.exists) {
            return _result(false, '"' + base + "." + _ZFX_EXT + '" already exists in '
                         + (category || "root") + ". The .ffx is at " + src.fsName);
        }

        var doc = {
            format:  _ZFX_FORMAT,
            version: _ZFX_VERSION,
            name:    base,
            // "text" or "fx". Kept near the top of the JSON on purpose: the
            // scan reads only the file's head to tell Text presets from FX+
            // without decoding the base64 payload lower down. Absent on older
            // files, which read back as "fx".
            assetType: (params && String(params.assetType) === "text") ? "text" : "fx",
            created: _nowIso(),
            app: {
                name:             "After Effects",
                version:          String(app.version || ""),
                expressionEngine: _expressionEngine()
            },
            source: {
                comp:               String(comp.name || ""),
                layers:             _layerNames(layers),
                selectedProperties: narrowed
            },
            // AE's own bytes, verbatim — effects, keyframes, easing, spatial
            // tangents and the custom-value blobs script cannot touch.
            payload: {
                kind:     "ffx",
                encoding: "base64",
                bytes:    bin.length,
                data:     _b64encode(bin)
            },
            expressions: exprs,
            dropdowns:   drops,
            // Custom effect (instance) names to restore after apply — AE's .ffx
            // drops them. In Effect Parade order, matched on apply by matchName.
            effectNames: _captureEffectNames(layers[0]),
            // Effect and animated-property names, so the browser can describe
            // the file without decoding the payload. Additive: an older reader
            // ignores it, and this reader tolerates its absence.
            contents:    contents
        };

        if (!_writeText(zfx, JSON.stringify(doc))) {
            return _result(false, "Could not write " + zfx.fsName);
        }

        // The .ffx was scaffolding; its bytes now live inside the .zfx. Only
        // remove one this run created — an existing preset AE overwrote is the
        // user's file, not ours to delete.
        var cleaned = false;
        if (!keepFfx && dlg.isNew) cleaned = _removedFile(src);

        var msg = "Saved " + base + "." + _ZFX_EXT + " → " + (category || "root")
                + " (" + exprs.length + " expression" + (exprs.length === 1 ? "" : "s")
                + (drops.length ? ", " + drops.length + " dropdown" + (drops.length === 1 ? "" : "s") : "")
                + ", " + bin.length + " bytes of preset data)";
        if (exprs.length && narrowed) {
            msg += "; only the " + narrowed + " selected propert"
                 + (narrowed === 1 ? "y was" : "ies were") + " in AE's save; deselect "
                 + "properties (click the layer name) to capture the whole layer";
        }
        if (!cleaned && !keepFfx && dlg.isNew) msg += " (the .ffx is also still at " + src.fsName + ")";
        if (keepFfx) msg += " (.ffx kept at " + src.fsName + ")";
        // Found outside the folders the panel watches. The .zfx is filed
        // correctly either way, but the stray .ffx is left alone: the panel
        // cannot prove it created that file rather than overwriting one of
        // yours, so deleting it would be a guess.
        if (dlg.rescued) {
            msg += ". AE's dialog was pointing at " + src.parent.fsName
                 + ". The .zfx was filed into " + (category || "root")
                 + " anyway, but the .ffx there was left in place (delete it by hand if it "
                 + "was not yours)";
        }

        return _result(true, msg, {
            path: zfx.fsName, name: base, expressions: exprs.length,
            payloadBytes: bin.length, ffxRemoved: cleaned,
            ffxPath: src.fsName, selectedProperties: narrowed
        });
    } catch (e) {
        return _result(false, "Exception: " + e.toString());
    }
}

// ── Apply a .zfx ─────────────────────────────────────────────────────────────
// Decode the embedded preset to a temp file, hand it to the same core the
// legacy path uses, then lay the expressions back on top.
function zae_applyPresetPlus(params) {
    try {
        var path = params && params.path ? String(params.path) : "";
        if (!path) return _result(false, "No preset path given.");
        var f = new File(path);
        if (!f.exists) return _result(false, "Preset not found: " + path);

        var reverse = !!(params && params.reverse);

        var txt = _readText(f);
        if (txt === null) return _result(false, "Could not read " + _baseName(f) + ".");

        var doc = _parseJson(txt);
        if (!doc || doc.format !== _ZFX_FORMAT) {
            return _result(false, _baseName(f) + " is not a ZeusPack preset.");
        }
        if (Number(doc.version) > _ZFX_VERSION) {
            return _result(false, _baseName(f) + " was written by a newer build (format v"
                         + doc.version + "; this one reads v" + _ZFX_VERSION + ").");
        }
        if (!doc.payload) return _result(false, _baseName(f) + " has no preset payload.");

        // Quick Save wrote these: rebuilt from JSON with no embedded .ffx. It
        // was removed because script cannot read everything an .ffx carries —
        // a Dropdown Menu Control's item list most visibly — so those presets
        // can no longer be applied. Say so plainly instead of failing on a
        // missing payload.
        if (String(doc.payload.kind) === "native") {
            return _result(false, _baseName(f) + " was written by Quick Save, which has been "
                         + "removed (it could not carry dropdown item lists or effect data that "
                         + "only AE's own preset format holds). Re-save it with Save Animation+.");
        }
        // Written before the save path required a single layer: records from
        // several source layers share the same property paths, so replaying all
        // of them would have each one overwrite the last. Keep the first
        // layer's and say so — the .ffx payload still applies in full.
        var multiSrc = 0;
        if (doc.expressions) {
            for (var mi = 0; mi < doc.expressions.length; mi++) {
                var ml = Number(doc.expressions[mi].layer || 0);
                if (ml > multiSrc) multiSrc = ml;
            }
        }

        if (!doc.payload.data) {
            return _result(false, _baseName(f) + " has no preset payload.");
        }

        var comp = app.project ? app.project.activeItem : null;
        if (!(comp instanceof CompItem)) return _result(false, "Open a composition first.");
        var layers = comp.selectedLayers;
        if (!layers || !layers.length) return _result(false, "Select at least one layer.");

        // applyPreset() needs a real file, so the payload is staged in temp and
        // removed again whatever happens.
        var bin = _b64decode(doc.payload.data);
        if (!bin.length) return _result(false, _baseName(f) + " has an empty preset payload.");

        var tmp = new File(Folder.temp.fsName + "/zeuspack_"
                         + (new Date()).getTime() + "_" + Math.floor(Math.random() * 1e6) + ".ffx");
        if (!_writeBinary(tmp, bin)) {
            try { tmp.remove(); } catch (eW) {}   // don't leave a partial file in temp
            return _result(false, "Could not stage the preset payload.");
        }

        var isTextPreset = (String(doc.assetType) === "text");
        var restored = null, r = null;
        app.beginUndoGroup(reverse ? "ZeusPack: Apply Preset+ (out)" : "ZeusPack: Apply Preset+ (in)");
        try {
            r = _applyPresetCore(comp, layers, tmp, {
                reverse: reverse,
                trim: params.trim !== false,
                effectNames: doc.effectNames,
                onApplied: function (ls) {
                    // Dropdown item lists are deliberately NOT replayed here.
                    //
                    // applyPreset() has already restored them from AE's own
                    // preset data, correctly and with the effects' custom names
                    // intact. Calling setPropertyParameters() on top does not
                    // edit the dropdown in place — it rebuilds the effect, which
                    // loses the name the user gave it. Two dropdowns named
                    // "Cursor Default" and "Cursor Hover" came back as
                    // "Cursor Hover" and "Cursor Hover 2", breaking every
                    // expression that referenced them by name. Two Glows were
                    // unaffected precisely because no dropdown code touched them.
                    //
                    // The captured list is kept in the file as metadata only.
                    restored = _restoreExpressions(ls, doc.expressions, multiSrc > 0);
                    return restored;
                }
            });

            // Stamp each applied layer so a later run can recognise what ZeusPack
            // put there. Both get a marker named just "<preset name>"; Text presets
            // carry the Control-panel auto-link kind, FX+ a recognition-only kind.
            // Inside the SAME undo group, so one Ctrl+Z removes preset and marker.
            if (r && r.applied) {
                for (var si = 0; si < layers.length; si++) {
                    try {
                        if (isTextPreset) _stampTextLayer(layers[si], f.fsName);
                        else              _stampFxLayer(layers[si], f.fsName);
                    } catch (eStamp) {}
                }
            }
        } finally {
            app.endUndoGroup();
            try { tmp.remove(); } catch (eT) {}
        }

        if (!r || !r.applied) return _result(false, "Could not apply to the selected layer(s).");

        var name = String(doc.name || _stripExt(_baseName(f)));
        var msg  = "Applied " + name + " to " + r.applied + " layer"
                 + (r.applied === 1 ? "" : "s") + _applyMsgTail(r, reverse);

        if (restored && restored.restored) {
            msg += ", restored " + restored.restored + " expression"
                 + (restored.restored === 1 ? "" : "s");
        }
        if (restored && restored.missing) {
            msg += ", " + restored.missing + " had no matching property here"
                 + (restored.unresolved.length ? " (" + restored.unresolved.join(", ") + ")" : "");
        }
        if (multiSrc > 0) {
            msg += ". NOTE: this file was saved from " + (multiSrc + 1) + " layers by an older "
                 + "build. Expressions are addressed by property path, so the extra layers' copies "
                 + 'would have overwritten each other; only "'
                 + String((doc.source && doc.source.layers && doc.source.layers[0]) || "the first layer")
                 + '" was restored. Re-save it one layer at a time.';
        }

        // The one failure a format cannot fix: the expression is intact but
        // points at something this comp does not have.
        var missingRefs = _missingRefs(comp, doc.expressions);
        if (missingRefs.length) {
            msg += ". Expects layer" + (missingRefs.length === 1 ? "" : "s")
                 + " not in this comp: " + missingRefs.join(", ");
        }

        var srcEngine = (doc.app && doc.app.expressionEngine) ? String(doc.app.expressionEngine) : "";
        var curEngine = _expressionEngine();
        if (srcEngine && curEngine && srcEngine !== curEngine) {
            msg += ". Authored for expression engine " + srcEngine + ", this project uses "
                 + curEngine + " (File ▸ Project Settings ▸ Expressions)";
        }

        // Effect-name restore diagnostics — visible in the log so a rename that
        // did not land can be traced without a debugger.
        var capNames = (doc.effectNames || []).length;
        if (capNames) {
            var dg = r.effectDiag || { renamed: 0, added: 0, tailMN: [] };
            msg += ". Effect names: captured " + capNames + ", renamed " + (r.renamedEffects || 0)
                 + " (preset added " + (dg.added || 0) + " effect" + ((dg.added === 1) ? "" : "s") + ")";
            if (capNames && !(r.renamedEffects) && dg.tailMN && dg.tailMN.length) {
                msg += " [applied types: " + dg.tailMN.join(", ")
                     + "; wanted: " + _effectNameMNs(doc.effectNames) + "]";
            }
        }

        return _result(true, msg, {
            applied: r.applied, comp: comp.name, name: name,
            trimmedProps: r.trimmedProps, trimmedKeys: r.trimmedKeys,
            reversed: r.reversedProps, reverseApplied: !!r.cmdId,
            expressionsRestored: restored ? restored.restored : 0,
            expressionsMissing:  restored ? restored.missing : 0,
            expressionsFailed:   restored ? restored.failed : 0,
            expressionsBroken:   r.expr ? r.expr.broken : 0,
            effectNamesCaptured: capNames, effectsRenamed: r.renamedEffects || 0,
            effectsAdded: r.effectDiag ? r.effectDiag.added : 0,
            missingRefs: missingRefs,
            sourceEngine: srcEngine, engine: curEngine
        });
    } catch (e) {
        try { app.endUndoGroup(); } catch (e9) {}
        return _result(false, "Exception: " + e.toString());
    }
}

// Read a .zfx's metadata without applying it — used for the card tooltip.
function zae_readPresetPlus(params) {
    try {
        var path = params && params.path ? String(params.path) : "";
        if (!path) return _result(false, "No preset path given.");
        var f = new File(path);
        if (!f.exists) return _result(false, "Preset not found: " + path);

        var doc = _parseJson(_readText(f) || "");
        if (!doc || doc.format !== _ZFX_FORMAT) {
            return _result(false, _baseName(f) + " is not a ZeusPack preset.");
        }
        // `properties[]` only appears in presets written by the removed Quick
        // Save; still counted so an old file reports honestly rather than as
        // having nothing in it.
        var nExpr = (doc.expressions || []).length;
        var props = doc.properties || [];
        for (var i = 0; i < props.length; i++) if (props[i].expression) nExpr++;

        return _result(true, "ok", {
            name: doc.name || "", version: doc.version || 0,
            created: doc.created || "", app: doc.app || null,
            source: doc.source || null,
            assetType: doc.assetType || "fx",
            kind: (doc.payload && doc.payload.kind) || "ffx",
            expressions: nExpr,
            // null for a .zfx written before contents were recorded, so the
            // panel can say "not recorded" instead of showing a false zero.
            contents: doc.contents || null,
            effects: (doc.effects || []).length,
            properties: props.length,
            payloadBytes: (doc.payload && doc.payload.bytes) || 0
        });
    } catch (e) {
        return _result(false, "Exception: " + e.toString());
    }
}

// Make or edit the preview project that sits beside a preset.
//
// A finished preset is three files sharing one base name:
//   Glow Pop.ffx   the preset itself
//   Glow Pop.aep   the project the preview was built in  ← this function
//   Glow Pop.mp4   the rendered preview the grid shows
//
// After Effects holds ONE project at a time, so both branches replace whatever
// is currently open. AE puts up its own save prompt when the current project is
// dirty; if the user cancels that, app.newProject()/app.open() return null and
// we report it rather than pressing on.
function zae_makePreviewComp(params) {
    try {
        var ffxPath = params && params.path ? String(params.path) : "";
        if (!ffxPath) return _result(false, "No preset path given.");

        var ffx = new File(ffxPath);
        if (!ffx.exists) return _result(false, "Asset not found: " + ffxPath);

        var name = params.name ? String(params.name) : _stripExt(_baseName(ffx));
        var aep  = new File(ffx.parent.fsName + "/" + name + ".aep");

        // ── Exists → just open it ──
        if (aep.exists) {
            var openedProj = app.open(aep);
            if (!openedProj) return _result(false, "Cancelled (current project kept).");
            return _result(true, "Opened " + name + ".aep", {
                path: aep.fsName, created: false
            });
        }

        // ── Missing → new project + comp, saved next to the .ffx ──
        var w   = params.width    ? Number(params.width)    : 480;
        var h   = params.height   ? Number(params.height)   : 270;
        var fps = params.fps      ? Number(params.fps)      : 30;
        var dur = params.duration ? Number(params.duration) : 3;

        var proj = app.newProject();
        if (!proj) return _result(false, "Cancelled (current project kept).");

        var comp = proj.items.addComp(name, w, h, 1, dur, fps);
        comp.openInViewer();

        // Save immediately so the .aep exists on disk and the grid can see it
        // on the next rescan, even if the user closes AE without saving again.
        proj.save(aep);

        return _result(true, "Created " + name + ".aep (" + w + "x" + h + " @ " + fps + "fps)", {
            path: aep.fsName, created: true, width: w, height: h, fps: fps, duration: dur
        });
    } catch (e) {
        return _result(false, "Exception: " + e.toString());
    }
}

// Pick the best available H.264 output module template.
//
// AE's render queue lost H.264 after CC 2014 and only got it back in 23.0
// (2023), and template names differ between versions — so rather than hardcode
// one, search what this install actually offers. A user-made template wins:
// create one called "ZeusPack Preview" with the exact settings you want and it
// is used verbatim, which is also the reliable way to pin the bitrate on
// versions where the codec options aren't scriptable.
var _PREFERRED_TEMPLATE = "ZeusPack Preview";

function _pickH264Template(om) {
    var list;
    try { list = om.templates; } catch (e) { return ""; }
    if (!list || !list.length) return "";

    var i;
    for (i = 0; i < list.length; i++) if (list[i] === _PREFERRED_TEMPLATE) return list[i];
    // Built-in names look like "H.264 - Match Render Settings - 15 Mbps".
    for (i = 0; i < list.length; i++) if (String(list[i]).indexOf("H.264") !== -1) return list[i];
    for (i = 0; i < list.length; i++) if (String(list[i]).toLowerCase().indexOf("h264") !== -1) return list[i];
    return "";
}

// Best-effort bitrate. The H.264 "Format Options" dialog is not exposed to
// scripting on most versions; getSettings/setSettings arrived in AE 22.0 and
// even then the settable keys vary. So: probe for a bitrate-ish key, set it,
// and report truthfully whether it took — never claim 8 Mbps we did not apply.
function _trySetBitrate(om, mbps) {
    var info = { supported: false, applied: false, key: "" };
    try {
        if (typeof om.getSettings !== "function" || typeof om.setSettings !== "function") return info;
        if (typeof GetSettingsFormat === "undefined") return info;
        info.supported = true;

        var s = om.getSettings(GetSettingsFormat.STRING_SETTABLE);
        for (var k in s) {
            if (!s.hasOwnProperty(k)) continue;
            if (String(k).toLowerCase().indexOf("bitrate") === -1) continue;
            var patch = {};
            patch[k] = String(mbps);
            try {
                om.setSettings(patch);
                info.applied = true;
                info.key = String(k);
            } catch (e2) { /* key exists but is not writable on this version */ }
        }
    } catch (e) { /* pre-22.0: no settings API at all */ }
    return info;
}

// Preview comps are authored at full size but exported small. AE's render
// settings express downscale as Full/Half/Third/Quarter, so an exact integer
// factor is required — 1920x1080 → 480x270 is exactly Quarter.
function _resolutionForScale(comp, targetW) {
    var r = comp.width / targetW;
    if (Math.abs(r - 1) < 0.01) return "Full";
    if (Math.abs(r - 2) < 0.01) return "Half";
    if (Math.abs(r - 3) < 0.01) return "Third";
    if (Math.abs(r - 4) < 0.01) return "Quarter";
    return "";                     // not a clean factor — render at comp size
}

// Same probe-and-report approach as the bitrate: RenderQueueItem settings only
// became scriptable in AE 22.0, so try and be honest about the outcome.
function _trySetResolution(rqItem, value) {
    var info = { supported: false, applied: false, key: "" };
    try {
        if (typeof rqItem.getSettings !== "function" || typeof rqItem.setSettings !== "function") return info;
        if (typeof GetSettingsFormat === "undefined") return info;
        info.supported = true;

        var s = rqItem.getSettings(GetSettingsFormat.STRING_SETTABLE);
        for (var k in s) {
            if (!s.hasOwnProperty(k)) continue;
            if (String(k).toLowerCase().indexOf("resolution") === -1) continue;
            var patch = {};
            patch[k] = value;
            try { rqItem.setSettings(patch); info.applied = true; info.key = String(k); } catch (e2) {}
        }
    } catch (e) {}
    return info;
}

// Render <name>.aep's comp straight to <name>.mp4 beside the preset.
function zae_exportPreview(params) {
    try {
        var ffxPath = params && params.path ? String(params.path) : "";
        if (!ffxPath) return _result(false, "No preset path given.");

        var ffx = new File(ffxPath);
        if (!ffx.exists) return _result(false, "Asset not found: " + ffxPath);

        var name = params.name ? String(params.name) : _stripExt(_baseName(ffx));
        var dir  = ffx.parent;
        var aep  = new File(dir.fsName + "/" + name + ".aep");
        if (!aep.exists) return _result(false, 'No "' + name + '.aep". Run Make Preview Comp first.');

        // Make sure the right project is open before touching the render queue.
        var cur = (app.project && app.project.file) ? app.project.file.fsName : "";
        if (cur !== aep.fsName) {
            if (!app.open(aep)) return _result(false, "Cancelled (current project kept).");
        }
        var proj = app.project;

        // The comp shares the preset's name; fall back to the only comp there is.
        var comp = null, compCount = 0, firstComp = null;
        for (var i = 1; i <= proj.numItems; i++) {
            var it = proj.item(i);
            if (!(it instanceof CompItem)) continue;
            compCount++;
            if (!firstComp) firstComp = it;
            if (it.name === name) comp = it;
        }
        if (!comp) comp = (compCount === 1 ? firstComp : null);
        if (!comp) return _result(false, 'No composition named "' + name + '" in the project.');

        // AE refuses to render onto an existing file, so clear the previous
        // preview. Deterministic target: <name>.mp4 in the preset's own folder.
        //
        // remove() RETURNS false on failure — it does not throw. Ignoring that
        // let a locked file survive the delete, and since the success check
        // below is existence, the STALE preview was then reported as a fresh
        // export. Bail out instead: a wrong preview is worse than no export.
        var out = new File(dir.fsName + "/" + name + ".mp4");
        var replaced = false;
        if (_fileAppeared(out.fsName)) {
            if (!_removedFile(out)) {
                return _result(false, 'Could not replace "' + name + '.mp4" (the file is open '
                             + "somewhere else). Close it and try again.");
            }
            replaced = true;
        }

        var rq = proj.renderQueue;

        // Take anything already queued OUT of this render, then put it back.
        //
        // rq.render() renders every ticked item, so someone else's overnight
        // job would otherwise be rendered alongside a 3-second thumbnail.
        // Un-ticking it is right; leaving it un-ticked is not. That is a
        // silent failure you find the next morning, when the render you
        // queued turns out never to have run.
        //
        // References, not indices: our own item is removed at the end, and
        // RenderQueueItem objects stay valid across that.
        var disarmed = [];
        for (var q = 1; q <= rq.numItems; q++) {
            try {
                var qi = rq.item(q);
                if (qi.status === RQItemStatus.QUEUED) { qi.render = false; disarmed.push(qi); }
            } catch (e2) {}
        }

        var rqItem = rq.items.add(comp);
        rqItem.render = true;

        // Runs on EVERY exit from here on, success or failure. Our queue item
        // is scaffolding: left behind, the queue collects one DONE row per
        // preview ever exported.
        // Safe to call at any point, including from the outer catch before
        // these have been assigned: `var` hoists them as undefined.
        function _releaseQueue() {
            try { if (rqItem) rqItem.remove(); } catch (eRm) {}
            if (!disarmed) return;
            for (var d = 0; d < disarmed.length; d++) {
                try { disarmed[d].render = true; } catch (eRe) {}
            }
            disarmed = [];      // idempotent, so a double call cannot re-tick
        }

        var targetW = params.width  ? Number(params.width)  : 480;
        var targetH = params.height ? Number(params.height) : 270;
        var resName = _resolutionForScale(comp, targetW);
        var bitrate = params.bitrate ? Number(params.bitrate) : 8;

        var res = { name: resName, applied: false, supported: false };
        var br  = { supported: false, applied: false, key: "" };
        var tpl = "";

        // ── Configure the queue item ─────────────────────────────
        // applyTemplate leaves the output module NAMED after the template.
        // setSettings then reads as "modify that template", and AE stops with
        // "The name of the selected output module is already in use." — a modal
        // ExtendScript cannot dismiss, so the export just hangs there.
        //
        // Renaming the module to something unique first breaks the collision:
        // the settings then apply to this queue item alone and the saved
        // template is left untouched. Dialogs are suppressed across the whole
        // block as a second line of defence, since exactly which calls prompt
        // varies between AE versions.
        var suppressed = false;
        try { app.beginSuppressDialogs(); suppressed = true; } catch (eSup) {}

        var configErr = "";
        try {
            // Downscale the 1080p authoring comp to the preview size.
            if (resName && resName !== "Full") {
                res = _trySetResolution(rqItem, resName);
                res.name = resName;
            }

            var om = rqItem.outputModule(1);
            tpl = _pickH264Template(om);
            if (!tpl) {
                configErr = "No H.264 output module on this AE version. Create an output module "
                          + 'template named "' + _PREFERRED_TEMPLATE + '" (H.264, ' + bitrate
                          + " Mbps), or render via Media Encoder.";
            } else {
                om.applyTemplate(tpl);
                try { om.name = "ZeusPack Export " + (new Date()).getTime(); } catch (eNm) {}
                br = _trySetBitrate(om, bitrate);
                om.file = out;
            }
        } catch (eCfg) {
            configErr = "Could not configure the render: " + eCfg.toString();
        } finally {
            if (suppressed) { try { app.endSuppressDialogs(false); } catch (eSup2) {} }
        }

        if (configErr) {
            _releaseQueue();
            return _result(false, configErr);
        }

        // Render OUTSIDE the suppression — a genuine render failure should be
        // visible rather than swallowed. Wrapped so a throw still hands the
        // queue back the way it was found.
        try { rq.render(); }
        catch (eRen) {
            _releaseQueue();
            return _result(false, "Render failed: " + eRen.toString());
        }

        // Re-stat rather than trusting `out` — see _fileAppeared.
        if (!_fileAppeared(out.fsName)) {
            _releaseQueue();
            return _result(false, "Render finished but no file appeared at " + out.fsName);
        }
        _releaseQueue();

        // Say what actually happened rather than what was requested — the size
        // and bitrate both depend on APIs older AE versions do not expose.
        var sizeNote;
        if (!resName)          sizeNote = "at comp size " + comp.width + "x" + comp.height + " (no clean downscale)";
        else if (resName === "Full") sizeNote = "at " + comp.width + "x" + comp.height;
        else if (res.applied)  sizeNote = "at " + targetW + "x" + targetH + " (" + resName + ")";
        else                   sizeNote = "at comp size " + comp.width + "x" + comp.height + " (could not set " + resName + " on this AE version)";

        var msg = "Exported " + name + ".mp4"
                + (replaced ? " (replaced)" : "")
                + " " + sizeNote
                + ", template: " + tpl
                + (br.applied ? ", bitrate set to " + bitrate + " Mbps"
                              : ", bitrate from template");
        return _result(true, msg, {
            path: out.fsName, template: tpl, replaced: replaced,
            bitrateApplied: br.applied, bitrateKey: br.key,
            bitrateSupported: br.supported, comp: comp.name,
            resolution: resName, resolutionApplied: res.applied,
            targetWidth: targetW, targetHeight: targetH
        });
    } catch (e) {
        // Last line of defence: an unexpected throw must not leave the user's
        // queue disarmed. Harmless if the release already ran.
        try { _releaseQueue(); } catch (eQ) {}
        return _result(false, "Exception: " + e.toString());
    }
}

// Which composition to render for a preview.
//
// Requiring the comp to share the asset's file name broke the moment anyone
// renamed the comp inside the project. Order now:
//   1. Whatever is ACTIVE in the project — "render what I'm looking at". When
//      the asset's project is already open this is the comp on screen.
//   2. A comp matching the asset name (the old rule, kept as a fallback).
//   3. The only comp, when there is only one.
//   4. The "main" comp: the one top-level comp not used as a layer inside any
//      other. Precomps are nested, so this finds what the project is about.
// Nothing matching leaves the choice to the user rather than guessing.
//
// activeItem can be null when the CEP panel has focus, which is exactly when
// this runs — hence the fallbacks rather than relying on it alone.
function _pickExportComp(proj, name) {
    var i, it;

    var active = null;
    try { active = proj.activeItem; } catch (eA) {}
    if (active && (active instanceof CompItem)) return { comp: active, how: "active" };

    var comps = [];
    for (i = 1; i <= proj.numItems; i++) {
        it = proj.item(i);
        if (it instanceof CompItem) comps.push(it);
    }
    if (!comps.length) return { comp: null, how: "none", comps: comps };

    for (i = 0; i < comps.length; i++) {
        if (comps[i].name === name) return { comp: comps[i], how: "name" };
    }
    if (comps.length === 1) return { comp: comps[0], how: "only" };

    var nested = {};
    for (i = 0; i < comps.length; i++) {
        var c = comps[i];
        var n = 0;
        try { n = c.numLayers; } catch (eN) { n = 0; }
        for (var L = 1; L <= n; L++) {
            var src = null;
            try { src = c.layer(L).source; } catch (eL) {}
            if (src && (src instanceof CompItem)) nested[src.id] = true;
        }
    }
    var top = [];
    for (i = 0; i < comps.length; i++) if (!nested[comps[i].id]) top.push(comps[i]);
    if (top.length === 1) return { comp: top[0], how: "main" };

    return { comp: null, how: "ambiguous", comps: top.length ? top : comps };
}

function _compNames(list) {
    var out = [];
    for (var i = 0; i < list.length; i++) out.push(list[i].name);
    return out.join(", ");
}

// Single-frame PNG preview, as an alternative to the mp4.
//
// CompItem.saveFrameToPng writes at COMP size, and the authoring comps are
// 1080p — a 2MB still per asset would be absurd for a thumbnail. So the frame is
// sampled through a temporary comp at the target size, which is removed again
// straight afterwards.
//
// The frame taken is the one under the playhead, so moving the time indicator in
// After Effects picks which frame becomes the preview.
function zae_exportImagePreview(params) {
    try {
        var assetPath = params && params.path ? String(params.path) : "";
        if (!assetPath) return _result(false, "No asset path given.");

        var f = new File(assetPath);
        if (!f.exists) return _result(false, "Asset not found: " + assetPath);

        var name = params.name ? String(params.name) : _stripExt(_baseName(f));
        var dir  = f.parent;
        var aep  = new File(dir.fsName + "/" + name + ".aep");
        if (!aep.exists) return _result(false, 'No "' + name + '.aep". Run Make Preview Comp first.');

        var cur = (app.project && app.project.file) ? app.project.file.fsName : "";
        if (cur !== aep.fsName) {
            if (!app.open(aep)) return _result(false, "Cancelled (current project kept).");
        }
        var proj = app.project;

        // The active comp wins — the comp inside the project does not have to be
        // named after the file.
        var pick = _pickExportComp(proj, name);
        var comp = pick.comp;
        if (!comp) {
            if (pick.how === "none") {
                return _result(false, "No composition in " + name + ".aep.");
            }
            return _result(false, "Several comps in " + name + ".aep and none is open. "
                         + "Open the one you want, then try again. (" + _compNames(pick.comps) + ")");
        }

        var targetW = params.width  ? Number(params.width)  : 480;
        var targetH = params.height ? Number(params.height) : 270;

        var out = new File(dir.fsName + "/" + name + ".png");
        var replaced = false;
        if (_fileAppeared(out.fsName)) {
            if (!_removedFile(out)) {
                return _result(false, 'Could not replace "' + name + '.png" (the file is open '
                             + "somewhere else). Close it and try again.");
            }
            replaced = true;
        }

        var t = 0;
        try { t = comp.time || 0; } catch (e2) {}

        app.beginUndoGroup("ZeusPack: Export Image Preview");
        var tmp = null;
        try {
            tmp = proj.items.addComp("__zp_preview", targetW, targetH, 1,
                                     Math.max(comp.duration, comp.frameDuration), comp.frameRate);
            var layer = tmp.layers.add(comp);
            var s = Math.min(targetW / comp.width, targetH / comp.height) * 100;
            layer.property("Transform").property("Scale").setValue([s, s]);
            tmp.saveFrameToPng(t, out);
        } finally {
            // Always clean up the scratch comp, even if the save threw.
            if (tmp) { try { tmp.remove(); } catch (e3) {} }
            app.endUndoGroup();
        }

        // Re-stat rather than trusting `out` — it was used to delete the previous
        // file, and AE wrote the new one through it. See _fileAppeared.
        if (!_fileAppeared(out.fsName)) {
            return _result(false, "Render finished but no file appeared at " + out.fsName);
        }

        // Name the comp when it isn't the file's own name — otherwise there is
        // no way to tell which of several comps ended up as the thumbnail.
        var fromNote = (comp.name === name) ? "" : ' from "' + comp.name + '"';

        return _result(true, "Exported " + name + ".png at " + targetW + "x" + targetH
                     + (replaced ? " (replaced)" : "") + fromNote
                     + " (frame at " + (Math.round(t * 100) / 100) + "s)", {
            path: out.fsName, width: targetW, height: targetH, time: t, replaced: replaced,
            comp: comp.name, pickedBy: pick.how
        });
    } catch (e) {
        try { app.endUndoGroup(); } catch (e9) {}
        return _result(false, "Exception: " + e.toString());
    }
}

// Every extension the panel treats as part of an asset.
function _assetExts() {
    var out = [_ZFX_EXT, "ffx", "aep"];
    for (var i = 0; i < _PREVIEW_EXTS.length; i++) out.push(_PREVIEW_EXTS[i]);
    return out;
}

// Every file that makes up one asset in `dir`.
//
// Two kinds, and move/rename/delete all need both:
//   * the base-name set, "<name>.zfx" / ".ffx" / ".aep" and its previews
//   * presets ATTACHED to it, "<name>__<label>.zfx" and their own sidecars
//
// Attached presets are drawn as part of the composition's card, so an action on
// that card has to reach them. Rename especially: the link IS the file name, so
// renaming the comp without renaming its presets' prefixes would silently
// orphan every one of them.
//
// `rename` is the new base name when the caller is renaming; each entry then
// carries the name it should take, prefix rewritten for attached presets.
function _assetFiles(dir, name, rename) {
    var out = [], entries;
    try { entries = dir.getFiles(); } catch (e) { return out; }
    if (!entries) return out;

    var wanted = _assetExts();
    var lower  = String(name).toLowerCase();
    var pre    = (String(name) + _OWNER_SEP).toLowerCase();

    for (var i = 0; i < entries.length; i++) {
        var e = entries[i];
        if (e instanceof Folder) continue;
        var n = _baseName(e), ext = _extOf(n), b = _stripExt(n), bl = b.toLowerCase();
        if (!_inList(wanted, ext)) continue;

        var owned;
        if (bl === lower) owned = false;
        else if (bl.length > pre.length && bl.substring(0, pre.length) === pre) owned = true;
        else continue;

        out.push({
            file: e, name: n, owned: owned,
            newName: rename
                ? (owned ? rename + _OWNER_SEP + b.substring(pre.length) + "." + ext
                         : rename + "." + ext)
                : n
        });
    }
    return out;
}

// Move an asset — every file sharing its base name — into another category.
//
// "The asset" is the .ffx/.aep plus its preview, so all of them travel
// together; leaving the preview behind would orphan it and blank the card.
// Only known extensions move, so unrelated files that happen to share the name
// are left alone.
function zae_moveAsset(params) {
    try {
        var root = params && params.root ? String(params.root) : "";
        var name = params && params.name ? String(params.name) : "";
        var from   = params && params.from   ? String(params.from)   : "";
        var to     = params && params.to     ? String(params.to)     : "";
        var bundle = params && params.bundle ? String(params.bundle) : "";

        if (!root || !name) return _result(false, "Nothing to move.");
        if (from === to) return _result(true, name + " is already in " + (to || "root"), { moved: 0 });

        var rootFolder = new Folder(root);
        if (!rootFolder.exists) return _result(false, "Folder not found: " + root);

        var src = from ? new Folder(rootFolder.fsName + "/" + from) : rootFolder;
        if (!src.exists) return _result(false, "Source folder not found: " + from);

        var dst = _targetFolder(root, to);
        if (!dst) return _result(false, "Could not open the target category.");

        // A collected project is a whole folder — move the tree, not the loose
        // files, or the .aep would arrive without its (Footage).
        if (bundle) {
            var bsrc = new Folder(rootFolder.fsName + "/" + bundle);
            if (!bsrc.exists) return _result(false, "Folder not found: " + bundle);
            var bname = _baseName(bsrc);
            var bdst  = new Folder(dst.fsName + "/" + bname);
            if (bdst.exists) return _result(false, '"' + (to || "root") + '" already has ' + bname);

            var mv = _moveTree(bsrc, bdst);
            if (!mv.ok) return _result(false, mv.message);
            return _result(true, "Moved " + name + " → " + (to || "root") + (mv.warn || ""), {
                moved: 1, to: to, bundle: (to ? to + "/" : "") + bname
            });
        }

        var i;
        // Attached presets travel with the composition they belong to: they are
        // drawn as part of its card, and leaving them behind would strand them
        // in the old category as loose cards.
        var moves = _assetFiles(src, name, null);
        if (!moves.length) return _result(false, "No files found for " + name + ".");

        // Refuse up front rather than half-moving: check every destination.
        var clash = [];
        for (i = 0; i < moves.length; i++) {
            if (new File(dst.fsName + "/" + moves[i].name).exists) clash.push(moves[i].name);
        }
        if (clash.length) {
            return _result(false, '"' + (to || "root") + '" already has ' + clash.join(", "));
        }

        // Two-phase — copy everything, then delete the originals. ExtendScript
        // has no cross-folder move, and a failure part-way through would
        // otherwise split an asset across two categories. Copies made before a
        // failure are rolled back.
        var copied = [];
        for (i = 0; i < moves.length; i++) {
            var target = dst.fsName + "/" + moves[i].name;
            var ok = false;
            try { ok = moves[i].file.copy(target); } catch (e2) { ok = false; }
            if (!ok) {
                for (var c = 0; c < copied.length; c++) {
                    try { new File(copied[c]).remove(); } catch (e3) {}
                }
                return _result(false, "Could not copy " + moves[i].name + ". Nothing was moved.");
            }
            copied.push(target);
        }

        var removed = 0;
        for (i = 0; i < moves.length; i++) {
            if (_removedFile(moves[i].file)) removed++;
        }

        var msg = "Moved " + name + " → " + (to || "root");
        if (removed !== moves.length) {
            msg += " (copied, but " + (moves.length - removed) + " original file(s) could not be deleted)";
        }
        return _result(true, msg, { moved: moves.length, removed: removed, to: to, files: copied.length });
    } catch (e) {
        return _result(false, "Exception: " + e.toString());
    }
}

// Rename a category folder. The files inside travel with it, so this is a plain
// folder rename — only the manifest needs patching, and only for a top-level
// category, since subcategories are never declared.
function zae_renameCategory(params) {
    try {
        var root = params && params.root ? String(params.root) : "";
        var path = params && params.path ? String(params.path) : "";
        var to   = params && params.to   ? String(params.to)   : "";
        to = to.replace(/^\s+|\s+$/g, "");

        if (!root || !path) return _result(false, "No folder to rename.");
        if (!to) return _result(false, "Enter a new name.");
        if (/[\\\/:\*\?"<>\|]/.test(to)) return _result(false, 'Name cannot contain \\ / : * ? " < > |');
        if (to === "." || to === "..") return _result(false, "Invalid name.");

        var rootFolder = new Folder(root);
        if (!rootFolder.exists) return _result(false, "Folder not found: " + root);

        var dir = new Folder(rootFolder.fsName + "/" + path.split("/").join("/"));
        if (!dir.exists) return _result(false, "Folder not found: " + path);

        var parts     = path.split("/");
        var oldName   = parts[parts.length - 1];
        var parentRel = parts.slice(0, parts.length - 1).join("/");
        if (to === oldName) return _result(true, "Name unchanged.", { path: path });

        var parentFolder = parentRel
            ? new Folder(rootFolder.fsName + "/" + parentRel)
            : rootFolder;

        var dest = new Folder(parentFolder.fsName + "/" + to);
        if (dest.exists && dest.fsName !== dir.fsName) {
            return _result(false, '"' + to + '" already exists there.');
        }

        var ok = false;
        try { ok = dir.rename(to); } catch (e2) { ok = false; }
        if (!ok) return _result(false, "Could not rename " + oldName + ".");

        // Top-level categories are declared; keep the manifest in step.
        var patched = false;
        if (!parentRel) {
            var cats = _readCategories(rootFolder);
            if (cats) {
                for (var i = 0; i < cats.length; i++) {
                    if (cats[i] === oldName) { cats[i] = to; patched = true; }
                }
                if (patched) _writeCategories(rootFolder, cats);
            }
        }

        var newPath = parentRel ? parentRel + "/" + to : to;
        return _result(true, "Renamed " + oldName + " → " + to, {
            path: newPath, from: path, manifestUpdated: patched
        });
    } catch (e) {
        return _result(false, "Exception: " + e.toString());
    }
}

// Delete a category folder.
//
// Empty ones only. The panel has no confirmation dialog and there is no undo,
// so a folder that still holds anything is refused with a list of what is in
// the way — "Reveal in Explorer" is one item above this in the same menu and
// is the right tool for deleting a folder full of work.
function zae_deleteCategory(params) {
    try {
        var root = params && params.root ? String(params.root) : "";
        var path = params && params.path ? String(params.path) : "";

        if (!root || !path) return _result(false, "No folder to delete.");
        if (path.indexOf("..") !== -1) return _result(false, "Invalid path.");

        var rootFolder = new Folder(root);
        if (!rootFolder.exists) return _result(false, "Folder not found: " + root);

        var dir = new Folder(rootFolder.fsName + "/" + path);
        if (!dir.exists) return _result(false, "Folder not found: " + path);

        var parts = path.split("/");
        var name  = parts[parts.length - 1];

        var entries = dir.getFiles() || [];
        var blocking = [], hidden = [], i;
        for (i = 0; i < entries.length; i++) {
            var n = _baseName(entries[i]);
            // Dotfiles and desktop.ini are OS litter, not the user's work —
            // they shouldn't be what stops a folder being tidied away.
            if (n.charAt(0) === "." || n.toLowerCase() === "desktop.ini") {
                if (!(entries[i] instanceof Folder)) hidden.push(entries[i]);
                continue;
            }
            blocking.push(n);
        }
        if (blocking.length) {
            var shown = blocking.slice(0, 3).join(", ");
            if (blocking.length > 3) shown += " and " + (blocking.length - 3) + " more";
            return _result(false, '"' + name + '" is not empty (' + shown + "). Empty it first.");
        }
        for (i = 0; i < hidden.length; i++) { try { hidden[i].remove(); } catch (eH) {} }

        var ok = false;
        try { ok = dir.remove(); } catch (e2) { ok = false; }
        // Same cached-state caution as _removedFile: believe the disk.
        if (!ok && new Folder(dir.fsName).exists) {
            return _result(false, "Could not delete " + name + ".");
        }

        // Top-level categories are declared; drop it from the manifest too, or
        // the rail would keep showing a row for a folder that is gone.
        var patched = false, cats = null;
        if (parts.length === 1) {
            cats = _readCategories(rootFolder);
            if (cats) {
                var kept = [];
                for (var j = 0; j < cats.length; j++) {
                    if (cats[j] === name) patched = true; else kept.push(cats[j]);
                }
                if (patched) { cats = kept; _writeCategories(rootFolder, cats); }
            }
        }

        return _result(true, 'Deleted "' + name + '"', {
            path: path, categories: cats, manifestUpdated: patched
        });
    } catch (e) {
        return _result(false, "Exception: " + e.toString());
    }
}

// Delete an asset: the .ffx/.aep and its previews, or the whole folder when it
// is a collected bundle.
//
// No emptiness guard like zae_deleteCategory has — the panel arms the menu item
// and requires a second click, and the files here are exactly the set the grid
// draws as one card. Only known extensions are touched, so an unrelated file
// that happens to share the base name survives.
function zae_deleteAsset(params) {
    try {
        var root   = params && params.root   ? String(params.root)   : "";
        var folder = params && params.folder ? String(params.folder) : "";
        var name   = params && params.name   ? String(params.name)   : "";
        var bundle = params && params.bundle ? String(params.bundle) : "";

        if (!root || !name) return _result(false, "Nothing to delete.");
        if (folder.indexOf("..") !== -1 || bundle.indexOf("..") !== -1) {
            return _result(false, "Invalid path.");
        }

        var rootFolder = new Folder(root);
        if (!rootFolder.exists) return _result(false, "Folder not found: " + root);

        // A collected project is a folder — the tree goes, footage included.
        if (bundle) {
            var bdir = new Folder(rootFolder.fsName + "/" + bundle);
            if (!bdir.exists) return _result(false, "Folder not found: " + bundle);
            if (!_removeTree(bdir)) {
                return _result(false, "Could not fully delete " + name
                             + ". Some files are open somewhere else.");
            }
            return _result(true, 'Deleted "' + name + '" and its collected folder',
                           { deleted: 1, bundle: bundle });
        }

        var dir = folder ? new Folder(rootFolder.fsName + "/" + folder) : rootFolder;
        if (!dir.exists) return _result(false, "Folder not found: " + folder);

        // Includes any preset attached to this composition. They are part of
        // the card being deleted, so leaving them would resurrect them as loose
        // cards the moment the owning .aep was gone. The panel names the count
        // in its confirmation.
        var i, targets = _assetFiles(dir, name, null);
        if (!targets.length) return _result(false, "No files found for " + name + ".");

        // remove() returns false rather than throwing, so a preview still held
        // open would otherwise be reported as deleted. A delete cannot be rolled
        // back, so a partial result is reported as the partial result it is.
        var gone = [], stuck = [];
        for (i = 0; i < targets.length; i++) {
            if (_removedFile(targets[i].file)) gone.push(targets[i].name);
            else stuck.push(targets[i].name);
        }

        if (stuck.length) {
            return _result(false, "Deleted " + gone.length + " of " + targets.length
                         + " file(s). " + stuck.join(", ") + " is open somewhere else.",
                         { deleted: gone.length, stuck: stuck });
        }
        return _result(true, 'Deleted "' + name + '" (' + gone.length + " file"
                     + (gone.length === 1 ? "" : "s") + ")",
                     { deleted: gone.length, files: gone });
    } catch (e) {
        return _result(false, "Exception: " + e.toString());
    }
}

// ── Folder trees ─────────────────────────────────────────────────────────────
// ExtendScript has no cross-folder move, and a collected bundle can be hundreds
// of megabytes, so ask the OS first — instant on the same volume — and fall
// back to a copy-then-delete walk only when that isn't available.
//
// The path is embedded in a shell command string, and wrapping it in double
// quotes does not neutralize everything: cmd.exe still expands %VAR% inside
// quotes, and a bare & can start a second command even when quoted. All of
// these characters are legal in Windows filenames and show up in real AE
// project names ("Q&A Intro", "50% Reveal"). Rather than try to escape two
// different shells correctly, refuse the shell move for a path containing any
// of them — _moveTree falls back to the copy+delete walk below, which is pure
// ExtendScript and never touches a shell. Only the same-volume "instant move"
// optimization is lost for those paths.
var _UNSAFE_WIN_SHELL   = /[&|<>^%!"]/;
var _UNSAFE_POSIX_SHELL = /[$`"\\!]/;

function _nativeMove(srcPath, dstPath) {
    var isWin  = String($.os).indexOf("Windows") !== -1;
    var unsafe = isWin ? _UNSAFE_WIN_SHELL : _UNSAFE_POSIX_SHELL;
    if (unsafe.test(srcPath) || unsafe.test(dstPath)) return false;
    try {
        var cmd = isWin
            ? 'cmd.exe /c move /Y "' + srcPath + '" "' + dstPath + '"'
            : 'mv "' + srcPath + '" "' + dstPath + '"';
        system.callSystem(cmd);
    } catch (e) { return false; }
    // callSystem's return value is inconsistent across hosts — trust the disk.
    return new Folder(dstPath).exists && !new Folder(srcPath).exists;
}

function _copyTree(src, dst) {
    if (!dst.exists && !dst.create()) return false;
    var entries;
    try { entries = src.getFiles(); } catch (e) { return false; }
    if (!entries) return false;
    for (var i = 0; i < entries.length; i++) {
        var e = entries[i], n = _baseName(e);
        if (e instanceof Folder) {
            if (!_copyTree(e, new Folder(dst.fsName + "/" + n))) return false;
        } else {
            var ok = false;
            try { ok = e.copy(dst.fsName + "/" + n); } catch (e2) { ok = false; }
            if (!ok) return false;
        }
    }
    return true;
}

// Only ever called on a tree we just copied in full, or on a half-finished
// copy we are rolling back.
function _removeTree(folder) {
    var entries;
    try { entries = folder.getFiles(); } catch (e) { return false; }
    if (entries) {
        for (var i = 0; i < entries.length; i++) {
            var e = entries[i], ok = false;
            try { ok = (e instanceof Folder) ? _removeTree(e) : _removedFile(e); } catch (e2) { ok = false; }
            if (!ok) return false;
        }
    }
    try { if (folder.remove()) return true; } catch (e3) {}
    return !new Folder(folder.fsName).exists;
}

function _moveTree(src, dst) {
    if (_nativeMove(src.fsName, dst.fsName)) return { ok: true };

    if (!_copyTree(src, dst)) {
        try { _removeTree(dst); } catch (e) {}   // leave no half-copy behind
        return { ok: false, message: "Could not copy " + _baseName(src) + ". Nothing was moved." };
    }
    if (!_removeTree(src)) {
        return { ok: true, warn: " (copied, but the original folder could not be deleted)" };
    }
    return { ok: true };
}

// Rename an asset — every file sharing its base name, so the .ffx/.aep/preview
// stay a set. Renaming only the .ffx would orphan the others.
function zae_renameAsset(params) {
    try {
        var root   = params && params.root   ? String(params.root)   : "";
        var folder = params && params.folder ? String(params.folder) : "";
        var from   = params && params.from   ? String(params.from)   : "";
        var to     = params && params.to     ? String(params.to)     : "";
        var bundle = params && params.bundle ? String(params.bundle) : "";
        to = to.replace(/^\s+|\s+$/g, "");

        if (!root || !from) return _result(false, "Nothing to rename.");
        if (!to) return _result(false, "Enter a new name.");
        if (/[\\\/:\*\?"<>\|]/.test(to)) return _result(false, 'Name cannot contain \\ / : * ? " < > |');
        if (to === from) return _result(true, "Name unchanged.", { renamed: 0, name: from });

        var rootFolder = new Folder(root);
        if (!rootFolder.exists) return _result(false, "Folder not found: " + root);
        // A bundle's files live inside its own folder, not in the category.
        var dir = bundle ? new Folder(rootFolder.fsName + "/" + bundle)
                : folder ? new Folder(rootFolder.fsName + "/" + folder)
                : rootFolder;
        if (!dir.exists) return _result(false, "Folder not found: " + (bundle || folder));

        // `to` is passed through, so an attached preset's prefix is rewritten
        // with the composition's new name and the link survives the rename.
        var i, targets = _assetFiles(dir, from, to);
        if (!targets.length) return _result(false, "No files found for " + from + ".");

        // Check every destination first, so a clash can't leave the set split
        // between two names. A file colliding with itself (case-only change) is
        // not a clash.
        var clash = [];
        for (i = 0; i < targets.length; i++) {
            var t = new File(dir.fsName + "/" + targets[i].newName);
            if (t.exists && t.fsName !== targets[i].file.fsName) clash.push(targets[i].newName);
        }
        if (clash.length) return _result(false, "Already exists: " + clash.join(", "));

        var done = [];
        for (i = 0; i < targets.length; i++) {
            var oldName = _baseName(targets[i].file);
            var ok = false;
            try { ok = targets[i].file.rename(targets[i].newName); } catch (e2) { ok = false; }
            if (!ok) {
                // rename() leaves the File pointing at its new name, so undoing
                // is just renaming it back.
                for (var r = 0; r < done.length; r++) {
                    try { done[r].file.rename(done[r].old); } catch (e3) {}
                }
                return _result(false, "Could not rename " + oldName + ". Nothing was changed.");
            }
            done.push({ file: targets[i].file, old: oldName });
        }

        // Keep a collected folder's name in step with the project inside it,
        // but only when it was named after that project to begin with — a
        // folder the user named something else is theirs, not ours to rewrite.
        var folderRenamed = "";
        if (bundle) {
            var dirName = _baseName(dir), want = null;
            if (dirName.toLowerCase() === from.toLowerCase()) want = to;
            else if (dirName.toLowerCase() === (from + " folder").toLowerCase()) want = to + " folder";

            if (want && want !== dirName) {
                var bParts    = bundle.split("/");
                var parentRel = bParts.slice(0, bParts.length - 1).join("/");
                var parentF   = parentRel ? new Folder(rootFolder.fsName + "/" + parentRel) : rootFolder;
                if (!new Folder(parentF.fsName + "/" + want).exists) {
                    try { if (dir.rename(want)) folderRenamed = want; } catch (eF) {}
                }
            }
        }

        return _result(true, "Renamed " + from + " → " + to,
            { renamed: done.length, name: to, folderRenamed: folderRenamed });
    } catch (e) {
        return _result(false, "Exception: " + e.toString());
    }
}

// Open the containing folder in Explorer/Finder — the quickest way to drop a
// rendered preview next to the preset.
function zae_revealPreset(params) {
    try {
        var p = params && params.path ? String(params.path) : "";
        if (!p) return _result(false, "No path given.");
        var f = new File(p);
        var dir = f.exists ? f.parent : new Folder(p);
        if (!dir || !dir.exists) return _result(false, "Folder not found.");
        dir.execute();
        return _result(true, "Opened " + dir.fsName, { path: dir.fsName });
    } catch (e) {
        return _result(false, "Exception: " + e.toString());
    }
}

// Every .ffx under a folder, keyed by path → mtime. Used to spot what AE's
// Save Animation Preset dialog just wrote.
// `maxDepth` defaults to _MAX_DEPTH. The rescue sweep passes a shallower one:
// it scans Documents and the Desktop, which can hold tens of thousands of files,
// and a preset saved by hand is never buried deep in them.
function _collectFfx(folder, depth, map, maxDepth) {
    if (maxDepth === undefined) maxDepth = _MAX_DEPTH;
    if (!folder || !folder.exists || depth > maxDepth) return;
    var entries;
    try { entries = folder.getFiles(); } catch (e) { return; }
    if (!entries) return;
    for (var i = 0; i < entries.length; i++) {
        var e = entries[i];
        if (e instanceof Folder) {
            var n = _baseName(e);
            if (n.charAt(0) === "." || _IGNORED_FOLDER.test(n)) continue;
            _collectFfx(e, depth + 1, map, maxDepth);
            continue;
        }
        if (_extOf(_baseName(e)) !== "ffx") continue;
        try { map[e.fsName] = e.modified ? e.modified.getTime() : 0; } catch (e2) {}
    }
}

// Where a preset saved "somewhere random" plausibly landed.
//
// Only swept when the watched folders came up empty, so the cost is paid by the
// one case that would otherwise lose the file entirely.
function _rescueRoots() {
    var out = [];
    function add(f) { try { if (f && f.exists) out.push(f); } catch (e) {} }
    add(Folder.desktop);
    try { if (app.project && app.project.file) add(app.project.file.parent); } catch (e1) {}
    add(Folder.myDocuments);
    return out;
}

// Nudge AE's file dialog toward the category folder.
//
// There is NO API for this — Save Animation Preset is a menu command with no
// arguments, and AE picks the start folder from its own last-used-directory
// memory, which every other file dialog in the app (import, save project,
// Collect Files) also writes to. That is why it wanders.
//
// Folder.current is the closest lever there is: it sets the ExtendScript
// process's working directory, which SOME native dialogs inherit as their
// default. Whether AE's does varies by version and platform, so this is a nudge
// and never a guarantee — the snapshot-and-diff below is what actually
// guarantees the file ends up in the right place. Restored afterwards so a
// changed CWD cannot leak into anything else that resolves a relative path.
function _withCurrentFolder(folder, fn) {
    var prev = null;
    try { prev = Folder.current; } catch (e) {}
    try { if (folder && folder.exists) Folder.current = folder; } catch (e2) {}
    try { return fn(); }
    finally { try { if (prev) Folder.current = prev; } catch (e3) {} }
}

// `relative` may be nested ("Text/Kinetic"). Folder.create() does not reliably
// make intermediate directories, so each segment is created in turn.
function _ensureFolder(root, relative) {
    var cur = new Folder(root);
    if (!cur.exists) return null;
    if (!relative) return cur;

    var parts = String(relative).split("/");
    for (var i = 0; i < parts.length; i++) {
        if (!parts[i]) continue;
        cur = new Folder(cur.fsName + "/" + parts[i]);
        if (!cur.exists && !cur.create()) return null;
    }
    return cur;
}

function _targetFolder(root, category) {
    return _ensureFolder(root, category);
}

// Save the current selection as a preset, into the chosen category.
//
// ExtendScript CANNOT save a preset to a path — "Save Animation Preset" is a
// menu command with no arguments, and AE's own dialog decides the destination.
// So: snapshot every .ffx we can see, fire the command (executeCommand blocks
// on the modal dialog), then find what appeared and move it into the category.
// Wherever the user points the dialog, the file ends up in the right place.
function zae_saveAnimationPreset(params) {
    try {
        var root     = params && params.root ? String(params.root) : "";
        var category = params && params.category ? String(params.category) : "";
        if (!root) return _result(false, "No preset folder selected.");

        var target = _targetFolder(root, category);
        if (!target) return _result(false, "Could not open the target folder.");

        var comp = app.project ? app.project.activeItem : null;
        if (!(comp instanceof CompItem)) return _result(false, "Open a composition first.");
        var layers = comp.selectedLayers;
        if (!layers || !layers.length) {
            return _result(false, "Select a layer, or just the properties/effects you want saved.");
        }

        // What AE is about to be asked to save.
        //
        // The panel cannot influence the CONTENTS of the .ffx: Save Animation
        // Preset is a menu command with no arguments, and AE alone decides what
        // goes in (it does include expressions). What the panel CAN do is say
        // what was on the layer beforehand, so "the preset never contained an
        // expression" is distinguishable from "the expression didn't survive
        // being applied".
        //
        // Read-only — this runs outside any undo group, so nothing is touched.
        var srcExpr = _auditExpressions(layers, false);

        // AE saves the SELECTED PROPERTIES when any are selected, and the whole
        // layer only when none are. That is the usual reason an expression goes
        // missing from a preset: it sits on a property outside the selection, so
        // it was never in the file to begin with.
        var narrowed = 0;
        try { narrowed = comp.selectedProperties ? comp.selectedProperties.length : 0; } catch (eSP) {}

        var exprNote = srcExpr.total
            ? " (" + srcExpr.total + " expression" + (srcExpr.total === 1 ? "" : "s") + " on the selection)"
            : " (no expressions on the selection)";
        if (srcExpr.total && narrowed) {
            exprNote += "; only the " + narrowed + " selected propert"
                      + (narrowed === 1 ? "y is" : "ies are") + " saved; deselect properties "
                      + "(click the layer name) to save the whole layer";
        }

        var dlg = _runSavePresetDialog(root, target);
        if (!dlg.ok) return _result(false, dlg.message);

        var src = dlg.file;
        var fileName = _baseName(src);
        var destPath = target.fsName + "/" + fileName;

        // Dialog already pointed at the category — nothing to move.
        if (src.fsName === destPath) {
            return _result(true, "Saved " + _stripExt(fileName) + exprNote, {
                path: destPath, moved: false,
                expressions: srcExpr.total, selectedProperties: narrowed
            });
        }

        var dest = new File(destPath);
        if (dest.exists) {
            return _result(false, '"' + fileName + '" already exists in that category. Saved to ' + src.fsName);
        }
        if (!src.copy(destPath)) {
            return _result(false, "Saved, but could not move it. It is at: " + src.fsName);
        }
        // Same unchecked-remove trap as the exports: a failure here leaves the
        // preset in BOTH places, and claiming a clean move would hide the
        // duplicate. Say so instead.
        var movedOut = _removedFile(src);

        return _result(true, "Saved " + _stripExt(fileName) + " → " + (category || "root")
                     + (movedOut ? "" : " (the original is also still at " + src.fsName + ")")
                     // Unlike the .zfx path, moving is right even for a rescued
                     // file: the .ffx IS the asset here, and AE had already
                     // written over whatever was at that path.
                     + (dlg.rescued ? " (AE's dialog was pointing at " + src.parent.fsName + ")" : "")
                     + exprNote, {
            path: destPath, moved: true, removedOriginal: movedOut, from: src.fsName,
            expressions: srcExpr.total, selectedProperties: narrowed
        });
    } catch (e) {
        return _result(false, "Exception: " + e.toString());
    }
}

// Immediate subfolders of `folder`, keyed by path. Used to spot the folder
// Collect Files just wrote.
function _subFolderMap(folder, map) {
    if (!folder || !folder.exists) return;
    var entries;
    try { entries = folder.getFiles(); } catch (e) { return; }
    if (!entries) return;
    for (var i = 0; i < entries.length; i++) {
        if (entries[i] instanceof Folder) map[entries[i].fsName] = true;
    }
}

// Save the whole open project as a collected asset, into the chosen category.
//
// Like Save Animation Preset, "Collect Files" is a MENU COMMAND — there is no
// app.project.collectFiles() and no way to pass it arguments. So its two
// settings cannot be scripted:
//   * "Collect Source Files: All" is a dropdown in the dialog. AE remembers the
//     last choice, so it is a one-time setup rather than a per-run chore.
//   * The destination is a folder chooser. The panel logs the exact path to aim
//     at, and if the user lands somewhere else this function moves the result
//     into the category afterwards.
//
// Everything either side of the dialog IS automated: the category folder is
// created, the collected folder is found, relocated if needed, and renamed from
// AE's "<name> folder" to plain "<name>".
function zae_saveCompAsPreset(params) {
    try {
        var root     = params && params.root ? String(params.root) : "";
        var category = params && params.category ? String(params.category) : "";
        if (!root) return _result(false, "No preset folder selected.");

        var proj = app.project;
        if (!proj) return _result(false, "No project open in After Effects.");
        // Collect Files works from the project ON DISK, and names its output
        // after the project file — an unsaved project has neither.
        if (!proj.file) return _result(false, "Save the project first (Collect Files needs a project file).");

        var name = _stripExt(_baseName(proj.file));
        if (!name) return _result(false, "Could not read the project name.");

        var target = _targetFolder(root, category);
        if (!target) return _result(false, "Could not open the target folder.");

        // Refuse up front rather than collecting into a collision: with a folder
        // of this name already there, "which one is new" becomes a guess.
        if (new Folder(target.fsName + "/" + name).exists) {
            return _result(false, '"' + name + '" already exists in ' + (category || "root") + ".");
        }

        var cmdId = 0;
        var names = ["Collect Files...", "Collect Files…", "Collect Files"];
        for (var i = 0; i < names.length && !cmdId; i++) {
            try { cmdId = app.findMenuCommandId(names[i]); } catch (e) {}
        }
        if (!cmdId) {
            return _result(false, "Could not find the Collect Files menu command on this AE version.");
        }

        // Where the collected folder might land: the category we want, the
        // preset root, and the project's own folder — AE's chooser opens at the
        // last used location, and the project's folder is the common default.
        var watched = [target, new Folder(root)];
        try { if (proj.file.parent) watched.push(proj.file.parent); } catch (eP) {}

        var before = {}, after = {}, w;
        for (w = 0; w < watched.length; w++) _subFolderMap(watched[w], before);

        app.executeCommand(cmdId);        // modal — returns once collected or cancelled

        for (w = 0; w < watched.length; w++) _subFolderMap(watched[w], after);

        // A collected folder is one that appeared AND holds a project.
        var found = null, fallback = null;
        for (var k in after) {
            if (!after.hasOwnProperty(k) || before.hasOwnProperty(k)) continue;
            var cand = new Folder(k);
            if (!_folderHasAep(cand)) continue;
            var cn = _baseName(cand).toLowerCase();
            // Prefer the one named after the project; anything else is a guess.
            if (cn === name.toLowerCase() || cn === (name + " folder").toLowerCase()) { found = cand; break; }
            if (!fallback) fallback = cand;
        }
        if (!found) found = fallback;
        if (!found) {
            return _result(false, "No collected folder found (cancelled, or collected outside "
                         + (category || "the preset root") + "). Expected it in: " + target.fsName);
        }

        // Relocate if the dialog pointed elsewhere.
        var moved = false;
        if (String(found.parent ? found.parent.fsName : "") !== target.fsName) {
            var dstPath = target.fsName + "/" + _baseName(found);
            if (new Folder(dstPath).exists) {
                return _result(false, "Collected to " + found.fsName
                             + ", but " + (category || "root") + " already has a folder of that name.");
            }
            var mv = _moveTree(found, new Folder(dstPath));
            if (!mv.ok) {
                return _result(false, "Collected to " + found.fsName + ", but could not move it: " + mv.message);
            }
            found = new Folder(dstPath);
            moved = true;
        }

        // AE always appends " folder". Drop it — but only if the result is still
        // recognisable as a bundle, since that suffix is one of the three signals
        // _bundleAep looks for. Renaming a folder out of the grid would be worse
        // than leaving AE's name on it.
        var renamed = "";
        var current = _baseName(found);
        if (current !== name && !new Folder(target.fsName + "/" + name).exists) {
            var ok = false;
            try { ok = found.rename(name); } catch (eR) { ok = false; }
            if (ok) {
                if (_bundleAep(found)) {
                    renamed = name;
                } else {
                    // No (Footage) and no report to fall back on — put it back.
                    try { found.rename(current); } catch (eR2) {}
                }
            }
        }

        var finalName = renamed || _baseName(found);
        var rel = (category ? category + "/" : "") + finalName;
        return _result(true, "Collected " + name + " → " + (category || "root")
                     + (moved ? " (moved from " + (proj.file.parent ? proj.file.parent.fsName : "elsewhere") + ")" : "")
                     + (renamed ? "" : ' (kept AE\'s folder name "' + finalName + '")'), {
            path: target.fsName + "/" + finalName, bundle: rel,
            name: finalName, moved: moved, renamed: !!renamed
        });
    } catch (e) {
        return _result(false, "Exception: " + e.toString());
    }
}

function _folderHasAep(folder) {
    var entries;
    try { entries = folder.getFiles(); } catch (e) { return false; }
    if (!entries) return false;
    for (var i = 0; i < entries.length; i++) {
        if (entries[i] instanceof Folder) continue;
        if (_extOf(_baseName(entries[i])) === "aep") return true;
    }
    return false;
}

// New asset: a full-size project + comp in the chosen category, ready to build
// a preset in. Unlike the small preview comp, this one is 1080p by default.
function zae_addAsset(params) {
    try {
        var root     = params && params.root ? String(params.root) : "";
        var category = params && params.category ? String(params.category) : "";
        var name     = params && params.name ? String(params.name) : "";
        name = name.replace(/^\s+|\s+$/g, "");

        if (!root) return _result(false, "No preset folder selected.");
        if (!name) return _result(false, "Enter a name.");
        if (/[\\\/:\*\?"<>\|]/.test(name)) return _result(false, 'Name cannot contain \\ / : * ? " < > |');

        var target = _targetFolder(root, category);
        if (!target) return _result(false, "Could not open the target folder.");

        var aep = new File(target.fsName + "/" + name + ".aep");
        if (aep.exists) return _result(false, '"' + name + '.aep" already exists there.');

        var w   = params.width    ? Number(params.width)    : 1920;
        var h   = params.height   ? Number(params.height)   : 1080;
        var fps = params.fps      ? Number(params.fps)      : 30;
        var dur = params.duration ? Number(params.duration) : 3;

        var proj = app.newProject();
        if (!proj) return _result(false, "Cancelled (current project kept).");

        var comp = proj.items.addComp(name, w, h, 1, dur, fps);
        comp.openInViewer();
        proj.save(aep);

        return _result(true, "Created " + name + ".aep (" + w + "x" + h + " @ " + fps + "fps)", {
            path: aep.fsName, width: w, height: h, fps: fps, category: category
        });
    } catch (e) {
        return _result(false, "Exception: " + e.toString());
    }
}

// ═══════════════════════════════════════════════════════════════
//  LAYER TOOLS — Group / Ungroup
// ═══════════════════════════════════════════════════════════════
// "Group" without a pre-comp: a control layer sized to the selection's
// bounding box, with the selection parented to it. Scaling or rotating the
// control moves the whole set, and nothing is nested into another timeline.
//
// The control is tagged through Layer.comment, which is a plain settable
// string that survives save/load and stays invisible unless the Comment column
// is shown. MEMBERSHIP is deliberately not stored: "who is parented to this
// control" is the membership, so it cannot drift out of sync the way a saved
// index list would.
var _GROUP_TAG = "zeusgroup";
var _GROUP_VER = "1";

function _isGroupControl(layer) {
    var c = "";
    try { c = String(layer.comment || ""); } catch (e) {}
    return c.indexOf(_GROUP_TAG + ":") === 0;
}

function _childrenOf(comp, control) {
    var out = [], idx = control.index;
    for (var i = 1; i <= comp.numLayers; i++) {
        var L = comp.layer(i), p = null;
        if (i === idx) continue;
        try { p = L.parent; } catch (e) { continue; }
        if (p && p.index === idx) out.push(L);
    }
    return out;
}

// ── Bounding box ─────────────────────────────────────────────────────────────
// sourceRectAtTime() reports the rect in the LAYER's own space, so each corner
// has to be pushed through that layer's transform and every transform above it
// to land in comp space. toComp() is expression-language only — there is no
// ExtendScript equivalent — so the matrix walk is done by hand.
//
// 2D only. A 3D layer needs the active camera and a perspective projection to
// place its corners, which is a different (and much larger) job; those layers
// still get parented, they just do not contribute to the box.

function _transformGroup(layer) {
    try { return layer.property("ADBE Transform Group"); } catch (e) { return null; }
}

function _propAt(layer, matchName, t, dflt) {
    try {
        var tg = _transformGroup(layer);
        if (!tg) return dflt;
        var p = tg.property(matchName);
        if (!p) return dflt;
        var v = p.valueAtTime(t, false);
        return (v === undefined || v === null) ? dflt : v;
    } catch (e) { return dflt; }
}

// Position needs its own reader: with dimensions separated the composite
// "ADBE Position" stops returning a usable value.
function _positionAt(layer, t) {
    try {
        var tg = _transformGroup(layer);
        if (!tg) return [0, 0];
        var p = tg.property("ADBE Position");
        var sep = false;
        try { sep = !!p.dimensionsSeparated; } catch (eS) {}
        if (sep) {
            var x = 0, y = 0;
            try { x = tg.property("ADBE Position_0").valueAtTime(t, false); } catch (eX) {}
            try { y = tg.property("ADBE Position_1").valueAtTime(t, false); } catch (eY) {}
            return [Number(x) || 0, Number(y) || 0];
        }
        var v = p.valueAtTime(t, false);
        return [Number(v[0]) || 0, Number(v[1]) || 0];
    } catch (e) { return [0, 0]; }
}

function _v2(v, dflt) {
    if (v === undefined || v === null) return dflt;
    if (typeof v === "number") return [v, v];
    if (v.length === undefined) return dflt;
    return [Number(v[0]) || 0, Number(v[1]) || 0];
}

// One layer's transform: layer space → its parent's space (comp space when
// the layer has no parent).
function _applyXform(layer, pt, t) {
    var a = _v2(_propAt(layer, "ADBE Anchor Point", t, [0, 0]), [0, 0]);
    var s = _v2(_propAt(layer, "ADBE Scale", t, [100, 100]), [100, 100]);
    var P = _positionAt(layer, t);
    var rot = Number(_propAt(layer, "ADBE Rotate Z", t, 0)) || 0;

    var x = (pt[0] - a[0]) * (s[0] / 100);
    var y = (pt[1] - a[1]) * (s[1] / 100);

    var rad = rot * Math.PI / 180;
    var c = Math.cos(rad), sn = Math.sin(rad);
    return [P[0] + x * c - y * sn, P[1] + x * sn + y * c];
}

function _layerPointToComp(layer, pt, t) {
    var cur = layer, p = [pt[0], pt[1]], guard = 0;
    while (cur && guard++ < 32) {
        p = _applyXform(cur, p, t);
        var nxt = null;
        try { nxt = cur.parent; } catch (e) { nxt = null; }
        cur = nxt;
    }
    return p;
}

// The four transformed corners, or null when the layer has no measurable rect.
function _layerCorners(layer, t) {
    var r = null;
    try { r = layer.sourceRectAtTime(t, true); } catch (e) { return null; }
    if (!r || r.width === undefined) return null;

    var pts = [
        [r.left, r.top],
        [r.left + r.width, r.top],
        [r.left + r.width, r.top + r.height],
        [r.left, r.top + r.height]
    ];
    var out = [];
    for (var i = 0; i < 4; i++) out.push(_layerPointToComp(layer, pts[i], t));
    return out;
}

function _unionBounds(layers, t) {
    var minX = null, minY = null, maxX = null, maxY = null, used = 0, skipped = [];

    for (var i = 0; i < layers.length; i++) {
        var L = layers[i];
        var is3d = false;
        try { is3d = !!L.threeDLayer; } catch (e) {}
        if (is3d) { skipped.push(String(L.name || "?")); continue; }
        if (!(L instanceof AVLayer)) { skipped.push(String(L.name || "?")); continue; }

        var c = _layerCorners(L, t);
        if (!c) { skipped.push(String(L.name || "?")); continue; }

        for (var k = 0; k < c.length; k++) {
            var x = c[k][0], y = c[k][1];
            if (minX === null || x < minX) minX = x;
            if (maxX === null || x > maxX) maxX = x;
            if (minY === null || y < minY) minY = y;
            if (maxY === null || y > maxY) maxY = y;
        }
        used++;
    }
    if (!used) return { ok: false, skipped: skipped };
    return {
        ok: true, used: used, skipped: skipped,
        minX: minX, minY: minY, maxX: maxX, maxY: maxY,
        w: maxX - minX, h: maxY - minY,
        cx: (minX + maxX) / 2, cy: (minY + maxY) / 2
    };
}

// Where the selection sits, in comp space.
//
// Preferred: the centre of the union bounding box, so the null lands in the
// visual middle of what is selected rather than the average of their origins.
//
// Fallback: the average of the layers own anchor positions, mapped to comp
// space. _layerPointToComp(layer, anchor) collapses to exactly the layer's
// position, so this works for 3D layers, cameras and anything else with no
// measurable rect — the cases that make the bounding box unavailable.
// `mode` picks WHICH centre, and the panel's gear button sets it:
//
//   "bounds" (default) the middle of the union bounding box, so the null lands
//                      in the visual middle of what is selected. Falls back to
//                      the anchor average when nothing has a measurable rect
//                      (3D layers, cameras, lights), because there is no box.
//
//   "anchor"           the average of the layers' own anchor points, mapped to
//                      comp space. Ignores how big anything is, so a wide
//                      background does not drag the handle off the thing you
//                      actually want to move; it is also the predictable choice
//                      when layers are already anchored where they should pivot.
//
// `from` reports which one was actually used, and "positions" vs "anchor"
// distinguishes the FALLBACK from the deliberate choice, so the log can say
// "nothing had a measurable rect" only when that is really why.
function _selectionCenter(layers, t, mode) {
    var skipped = [];

    if (mode !== "anchor") {
        var b = _unionBounds(layers, t);
        if (b.ok) {
            return { x: b.cx, y: b.cy, from: "bounds", w: b.w, h: b.h, skipped: b.skipped };
        }
        skipped = b.skipped;
    }

    var sx = 0, sy = 0, n = 0;
    for (var i = 0; i < layers.length; i++) {
        var a = _v2(_propAt(layers[i], "ADBE Anchor Point", t, [0, 0]), [0, 0]);
        var p = _layerPointToComp(layers[i], a, t);
        sx += p[0]; sy += p[1]; n++;
    }
    if (!n) return null;
    return { x: sx / n, y: sy / n,
             from: (mode === "anchor" ? "anchor" : "positions"),
             w: 0, h: 0, skipped: skipped };
}

// The panel sends "anchor" or "bounds"; anything else means the default.
function _centerMode(params) {
    return (params && String(params.center) === "anchor") ? "anchor" : "bounds";
}

// A plain After Effects null, centred on the selection.
//
// A null is always 100x100 and its content runs from its top-left, so the
// anchor is moved to the middle: that makes the layer POSITION the centre of
// the square, which is both where we want it placed and the point it scales
// and rotates about.
function _makeGroupNull(comp, name) {
    var n = comp.layers.addNull(comp.duration);
    try { n.name = name; } catch (eN) {}
    try { n.property("ADBE Transform Group").property("ADBE Anchor Point").setValue([50, 50]); } catch (eA) {}
    // Visible timeline marker on the spawned null — just its name ("Group"), kind
    // "group" in the hidden parameters. Cosmetic/identifying only: the machine
    // recognition of a group null still rides on its layer comment (_GROUP_TAG).
    try { _stampLayerMarker(n, String(name), "", "group", _TEXT_PREFIX + String(name)); } catch (eMk) {}
    return n;
}

function _setControlPos(control, cx, cy) {
    try { control.property("ADBE Transform Group").property("ADBE Position").setValue([cx, cy]); } catch (e) {}
}

function zae_groupLayers(params) {
    try {
        params = params || {};

        var comp = app.project ? app.project.activeItem : null;
        if (!(comp instanceof CompItem)) return _result(false, "Open a composition first.");

        var sel = comp.selectedLayers;
        if (!sel || !sel.length) return _result(false, "Select the layers you want to group.");

        // Grouping a control would nest groups by accident; that is what
        // dragging one onto another is for.
        var members = [], i;
        for (i = 0; i < sel.length; i++) members.push(sel[i]);

        var t = 0;
        try { t = comp.time; } catch (eT) {}

        var ctr = _selectionCenter(members, t, _centerMode(params));
        if (!ctr) return _result(false, "Could not work out where the selection is.");

        // Only reparent the ROOTS of the selection — a layer already parented to
        // another selected layer keeps its existing hierarchy.
        var roots = [];
        for (i = 0; i < members.length; i++) {
            var p = null;
            try { p = members[i].parent; } catch (e2) { p = null; }
            var inSel = false;
            if (p) {
                for (var j = 0; j < members.length; j++) {
                    if (members[j].index === p.index) { inSel = true; break; }
                }
            }
            if (!inSel) roots.push(members[i]);
        }
        if (!roots.length) return _result(false, "Nothing to group. Every selected layer is already parented inside the selection.");

        // Index of the topmost member, read before anything is added.
        var topIndex = members[0].index;
        for (i = 1; i < members.length; i++) if (members[i].index < topIndex) topIndex = members[i].index;
        var topLayer = comp.layer(topIndex);

        var name = params.name ? String(params.name) : "Group";

        app.beginUndoGroup("ZeusPack: Group");
        var nul = null;
        try {
            nul = _makeGroupNull(comp, name);
            _setControlPos(nul, ctr.x, ctr.y);

            try {
                nul.comment = _GROUP_TAG + ":" + _GROUP_VER + ":" + (new Date()).getTime();
            } catch (eC) {}
            try { nul.moveBefore(topLayer); } catch (eM) {}

            for (i = 0; i < roots.length; i++) {
                // AE compensates the child's transform, so nothing jumps.
                try { roots[i].parent = nul; } catch (e3) {}
            }
        } finally {
            app.endUndoGroup();
        }

        var msg = "Grouped " + roots.length + " layer" + (roots.length === 1 ? "" : "s")
                + " under \"" + name + "\", null centred at "
                + Math.round(ctr.x) + "," + Math.round(ctr.y);
        if (ctr.from === "positions") {
            // No measurable rect anywhere (3D layers, cameras, lights), so the
            // centre is the average of their positions rather than of a box.
            msg += " (averaged from layer positions, nothing had a measurable rect)";
        } else if (ctr.from === "anchor") {
            msg += " (averaged from the layers' anchor points)";
        }
        if (ctr.skipped && ctr.skipped.length) {
            var shown = ctr.skipped.slice(0, 3).join(", ");
            if (ctr.skipped.length > 3) shown += " and " + (ctr.skipped.length - 3) + " more";
            msg += "; not counted toward the centre: " + shown + " (3D or no rect)";
        }

        return _result(true, msg, {
            name: name, centerX: ctr.x, centerY: ctr.y, centredFrom: ctr.from,
            parented: roots.length, skipped: ctr.skipped || []
        });
    } catch (e) {
        try { app.endUndoGroup(); } catch (e9) {}
        return _result(false, "Exception: " + e.toString());
    }
}

// Ungroup: hand the children back to whatever the control was parented to
// (null = comp), then delete the control. Reparenting to the control's own
// parent rather than to nothing is what keeps nested groups intact.
function zae_ungroupLayers(params) {
    try {
        var comp = app.project ? app.project.activeItem : null;
        if (!(comp instanceof CompItem)) return _result(false, "Open a composition first.");

        var sel = comp.selectedLayers;
        if (!sel || !sel.length) return _result(false, "Select a group (or a layer inside one).");

        // Accept either the control itself or any child of one.
        var controls = [], i, j;
        for (i = 0; i < sel.length; i++) {
            var cand = null;
            if (_isGroupControl(sel[i])) cand = sel[i];
            else {
                var p = null;
                try { p = sel[i].parent; } catch (e) { p = null; }
                if (p && _isGroupControl(p)) cand = p;
            }
            if (!cand) continue;
            var dup = false;
            for (j = 0; j < controls.length; j++) if (controls[j].index === cand.index) { dup = true; break; }
            if (!dup) controls.push(cand);
        }
        if (!controls.length) {
            return _result(false, "No ZeusPack group in the selection. Select the group layer itself, or one of its children.");
        }

        app.beginUndoGroup("ZeusPack: Ungroup");
        var freed = 0, removed = 0;
        try {
            for (i = 0; i < controls.length; i++) {
                var control = controls[i];
                var kids = _childrenOf(comp, control);
                var up = null;
                try { up = control.parent; } catch (eP) { up = null; }

                for (j = 0; j < kids.length; j++) {
                    // AE preserves the world transform on both sides of this.
                    try { kids[j].parent = up; freed++; } catch (e2) {}
                }
                try { control.remove(); removed++; } catch (e4) {}
            }
        } finally {
            app.endUndoGroup();
        }

        return _result(true, "Ungrouped " + removed + " group" + (removed === 1 ? "" : "s")
                     + ", released " + freed + " layer" + (freed === 1 ? "" : "s"),
                     { groups: removed, released: freed });
    } catch (e) {
        try { app.endUndoGroup(); } catch (e9) {}
        return _result(false, "Exception: " + e.toString());
    }
}

// Move a group's null back to the centre of its children.
//
// The null is placed at the selection centre when the group is made, but that
// is a snapshot: move the children afterwards and the handle is left behind,
// off to one side of what it controls. This brings it back.
//
// Moving a parent normally drags its children with it, so the children are
// detached first and reattached after. Parenting preserves the world transform
// in both directions, so nothing of theirs moves — only the null does.
function zae_recenterGroup(params) {
    try {
        params = params || {};

        var comp = app.project ? app.project.activeItem : null;
        if (!(comp instanceof CompItem)) return _result(false, "Open a composition first.");

        var sel = comp.selectedLayers;
        if (!sel || !sel.length) return _result(false, "Select a group (or a layer inside one).");

        var control = null, i;
        for (i = 0; i < sel.length && !control; i++) {
            if (_isGroupControl(sel[i])) control = sel[i];
            else {
                var p = null;
                try { p = sel[i].parent; } catch (e) { p = null; }
                if (p && _isGroupControl(p)) control = p;
            }
        }
        if (!control) return _result(false, "No ZeusPack group in the selection. Select the null itself, or one of its children.");

        var kids = _childrenOf(comp, control);
        if (!kids.length) return _result(false, '"' + control.name + '" has no layers in it.');

        var t = 0;
        try { t = comp.time; } catch (eT) {}

        var ctr = _selectionCenter(kids, t, _centerMode(params));
        if (!ctr) return _result(false, "Could not work out where those layers are.");

        app.beginUndoGroup("ZeusPack: Recenter Group");
        try {
            for (i = 0; i < kids.length; i++) { try { kids[i].parent = null; } catch (e2) {} }
            _setControlPos(control, ctr.x, ctr.y);
            for (i = 0; i < kids.length; i++) { try { kids[i].parent = control; } catch (e3) {} }
        } finally {
            app.endUndoGroup();
        }

        return _result(true, "Recentred \"" + control.name + "\" on its " + kids.length
                     + " layer" + (kids.length === 1 ? "" : "s") + ", now at "
                     + Math.round(ctr.x) + "," + Math.round(ctr.y)
                     + (ctr.from === "positions" ? " (averaged from layer positions)"
                        : ctr.from === "anchor"    ? " (averaged from the layers' anchor points)" : ""),
                     { centerX: ctr.x, centerY: ctr.y, children: kids.length, centredFrom: ctr.from });
    } catch (e) {
        try { app.endUndoGroup(); } catch (e9) {}
        return _result(false, "Exception: " + e.toString());
    }
}

// ── Decompose ────────────────────────────────────────────────────────────────
// Lift a precomp's layers back into the comp around it, keeping them exactly
// where they looked before.
//
// Two APIs carry this, and both are load-bearing:
//
//   copyToComp()        — moves a layer to another comp WITH its keyframes,
//                         effects, masks and expressions intact. Rebuilding a
//                         layer by hand cannot reproduce shape or text data, so
//                         there is no fallback if this is unavailable.
//
//   setParentWithJump() — parents WITHOUT the transform compensation that
//                         `layer.parent = x` applies. Normal parenting keeps a
//                         layer visually still, which is exactly wrong here: the
//                         inner layers hold precomp-space values that we WANT
//                         reinterpreted through the precomp layer's transform.
//                         Jumping is the whole mechanism.
//
// THE PRECOMP LAYER IS ALWAYS DELETED, and normally nothing replaces it:
//
//   identity + static  → nothing to do; the layers land where they were.
//   static transform   → BAKED into the extracted layers' own values, so the
//                        timeline is left completely clean. See the baking
//                        block above for the maths.
//   cannot bake exactly → a null carries the transform instead, and the log
//                        says which of the three reasons applied: an animated
//                        precomp transform, a 3D precomp layer, or a shear
//                        (non-uniform precomp scale on a rotated layer). No
//                        single AE layer transform can express those.
function _transformProps(layer) {
    var tg = _transformGroup(layer);
    if (!tg) return [];
    var out = [], names = ["ADBE Anchor Point", "ADBE Position", "ADBE Scale",
                           "ADBE Rotate Z", "ADBE Rotate X", "ADBE Rotate Y",
                           "ADBE Orientation", "ADBE Opacity",
                           "ADBE Position_0", "ADBE Position_1", "ADBE Position_2"];
    for (var i = 0; i < names.length; i++) {
        var p = null;
        try { p = tg.property(names[i]); } catch (e) { p = null; }
        if (p) out.push({ name: names[i], prop: p });
    }
    return out;
}

// Copy one property's animation, or its static value, onto another.
//
// Ease is set BEFORE the interpolation type: setTemporalEaseAtKey() forces a key
// to Bezier, so doing it the other way round silently discards Hold and Linear
// keys. An expression is carried across rather than baked.
//
// `dims` (optional) truncates array values and spatial tangents to that many
// components — for copying a 3D layer's transform onto a 2D one, where a
// 3-component value would throw.
function _copyPropAnimation(src, dst, dims) {
    var n = 0;
    try { n = src.numKeys; } catch (e) { n = 0; }

    var expr = "";
    try { expr = src.expression || ""; } catch (e2) {}

    function fit(v) {
        if (!dims || v === null || v === undefined || typeof v === "number" || v.length === undefined) return v;
        var out = [];
        for (var d = 0; d < dims && d < v.length; d++) out.push(v[d]);
        return out;
    }

    if (!n) {
        try { dst.setValue(fit(src.value)); } catch (e3) {}
        if (expr) { try { dst.expression = expr; } catch (e4) {} }
        return;
    }

    var spatial = false;
    try {
        var vt = src.propertyValueType;
        spatial = (vt === PropertyValueType.TwoD_SPATIAL || vt === PropertyValueType.ThreeD_SPATIAL);
    } catch (e5) {}

    var i;
    for (i = 1; i <= n; i++) {
        try { dst.setValueAtTime(src.keyTime(i), fit(src.keyValue(i))); } catch (e6) {}
    }
    var m = 0;
    try { m = dst.numKeys; } catch (e7) { m = 0; }

    for (i = 1; i <= n && i <= m; i++) {
        var ie = null, oe = null;
        try { ie = src.keyInTemporalEase(i); oe = src.keyOutTemporalEase(i); } catch (e8a) {}
        // Temporal ease is one entry per dimension for non-spatial arrays
        // (Scale), so a 3D→2D copy has to drop the Z entry too.
        if (dims && ie && ie.length > dims) { ie = ie.slice(0, dims); oe = oe.slice(0, dims); }
        try { if (ie && oe) dst.setTemporalEaseAtKey(i, ie, oe); } catch (e8) {}
        try { dst.setInterpolationTypeAtKey(i, src.keyInInterpolationType(i), src.keyOutInterpolationType(i)); } catch (e9) {}
        if (spatial) {
            try { dst.setSpatialTangentsAtKey(i, fit(src.keyInSpatialTangent(i)), fit(src.keyOutSpatialTangent(i))); } catch (eA) {}
            try { dst.setRovingAtKey(i, src.keyRoving(i)); } catch (eB) {}
            try { dst.setSpatialContinuousAtKey(i, src.keySpatialContinuous(i)); } catch (eC) {}
            try { dst.setSpatialAutoBezierAtKey(i, src.keySpatialAutoBezier(i)); } catch (eD) {}
        }
        try { dst.setTemporalContinuousAtKey(i, src.keyTemporalContinuous(i)); } catch (eE) {}
        try { dst.setTemporalAutoBezierAtKey(i, src.keyTemporalAutoBezier(i)); } catch (eF) {}
    }
    if (expr) { try { dst.expression = expr; } catch (eG) {} }
}

// ── Baking the precomp layer's transform into the layers themselves ─────────
// The clean result: no null, no leftover layer, the extracted layers simply
// carry the transform in their own values.
//
// AE composes a layer as  v -> p + L.(v - a),  L = R(rotation).S(scale).
// Nesting gives:
//     v -> Pp + L_P.(Cp - Pa)  +  L_P.L_C.(v - Ca)
// which is a single layer transform with
//     anchor   = Ca                    (unchanged)
//     position = Pp + L_P.(Cp - Pa)
//     rotation = Cr + Pr
//     scale    = Cs * Ps / 100
//
// That identity only holds while L_P.L_C stays a rotation-and-scale. A
// NON-UNIFORM precomp scale combined with a rotated child produces a shear,
// which no single AE layer transform can express — that case, and an animated
// precomp transform (where the composition is time-varying), fall back to a
// null carrier instead of silently producing something wrong.
//
// Only ROOTS are baked: a layer parented to another extracted layer already
// inherits the correction through its parent.
function _bakeInfo(P, t) {
    var Pa  = _v2(_propAt(P, "ADBE Anchor Point", t, [0, 0]), [0, 0]);
    var Pp  = _positionAt(P, t);
    var Ps  = _v2(_propAt(P, "ADBE Scale", t, [100, 100]), [100, 100]);
    var Pr  = Number(_propAt(P, "ADBE Rotate Z", t, 0)) || 0;
    var rad = Pr * Math.PI / 180;
    return {
        a: Pa, p: Pp, s: Ps, r: Pr,
        cos: Math.cos(rad), sin: Math.sin(rad),
        uniform: Math.abs(Ps[0] - Ps[1]) < 0.001
    };
}

// Linear part only — for tangents and other direction vectors.
function _mapVec(info, v) {
    var x = (Number(v[0]) || 0) * info.s[0] / 100;
    var y = (Number(v[1]) || 0) * info.s[1] / 100;
    var out = [x * info.cos - y * info.sin, x * info.sin + y * info.cos];
    if (v.length > 2) out.push(Number(v[2]) || 0);   // Z passes through untouched
    return out;
}

function _mapPoint(info, v) {
    var d = _mapVec(info, [(Number(v[0]) || 0) - info.a[0], (Number(v[1]) || 0) - info.a[1]]);
    var out = [info.p[0] + d[0], info.p[1] + d[1]];
    if (v.length > 2) out.push(Number(v[2]) || 0);
    return out;
}

// Rewrite every value of a property through `fn`, keyframes included, keeping
// the key times and their shaping. `vecFn` maps spatial tangents, which are
// directions rather than points.
function _bakeProp(prop, fn, vecFn) {
    if (!prop) return;
    var n = 0;
    try { n = prop.numKeys; } catch (e) { return; }

    if (!n) {
        try { prop.setValue(fn(prop.value)); } catch (e2) {}
        return;
    }

    // Read everything first: rewriting values in place can reset the shaping.
    var keys = [], i;
    for (i = 1; i <= n; i++) {
        var k = {};
        try { k.t = prop.keyTime(i); } catch (e3) { continue; }
        try { k.v = fn(prop.keyValue(i)); } catch (e4) { continue; }
        try { k.ie = prop.keyInTemporalEase(i);  k.oe = prop.keyOutTemporalEase(i); } catch (e5) {}
        try { k.ii = prop.keyInInterpolationType(i); k.oi = prop.keyOutInterpolationType(i); } catch (e6) {}
        if (vecFn) {
            try { k.it = vecFn(prop.keyInSpatialTangent(i)); k.ot = vecFn(prop.keyOutSpatialTangent(i)); } catch (e7) {}
            try { k.rov = prop.keyRoving(i); } catch (e8) {}
        }
        keys.push(k);
    }

    for (i = 0; i < keys.length; i++) {
        try { prop.setValueAtTime(keys[i].t, keys[i].v); } catch (e9) {}
    }
    for (i = 0; i < keys.length; i++) {
        var idx = i + 1;
        try { if (keys[i].ie && keys[i].oe) prop.setTemporalEaseAtKey(idx, keys[i].ie, keys[i].oe); } catch (eA) {}
        try { if (keys[i].ii !== undefined) prop.setInterpolationTypeAtKey(idx, keys[i].ii, keys[i].oi); } catch (eB) {}
        if (vecFn) {
            try { if (keys[i].it && keys[i].ot) prop.setSpatialTangentsAtKey(idx, keys[i].it, keys[i].ot); } catch (eC) {}
            try { if (keys[i].rov !== undefined) prop.setRovingAtKey(idx, keys[i].rov); } catch (eD) {}
        }
    }
}

// Why this layer cannot be baked, or "" when it can.
function _bakeBlocker(info, layer) {
    var rot = 0, rotKeys = 0;
    try { rot = Number(_propAt(layer, "ADBE Rotate Z", 0, 0)) || 0; } catch (e) {}
    try {
        var rp = _transformGroup(layer).property("ADBE Rotate Z");
        rotKeys = rp ? rp.numKeys : 0;
    } catch (e2) {}
    var rotated = (Math.abs(rot) > 0.001) || rotKeys > 0;
    if (!info.uniform && rotated) {
        return "a non-uniform precomp scale combined with a rotated layer is a shear";
    }
    return "";
}

function _bakeLayer(info, layer) {
    var tg = _transformGroup(layer);
    if (!tg) return;

    var sep = false;
    try { sep = !!tg.property("ADBE Position").dimensionsSeparated; } catch (e) {}
    if (sep) {
        // Separated components cannot be mapped independently — the mapping
        // mixes X and Y. Rejoin them so the composite can be rewritten.
        try { tg.property("ADBE Position").dimensionsSeparated = false; } catch (e2) {}
    }

    _bakeProp(tg.property("ADBE Position"),
              function (v) { return _mapPoint(info, v); },
              function (v) { return _mapVec(info, v); });

    if (Math.abs(info.r) > 0.001) {
        _bakeProp(tg.property("ADBE Rotate Z"),
                  function (v) { return (Number(v) || 0) + info.r; }, null);
    }
    if (Math.abs(info.s[0] - 100) > 0.001 || Math.abs(info.s[1] - 100) > 0.001) {
        _bakeProp(tg.property("ADBE Scale"), function (v) {
            var out = [(Number(v[0]) || 0) * info.s[0] / 100,
                       (Number(v[1]) || 0) * info.s[1] / 100];
            if (v.length > 2) out.push(Number(v[2]) || 0);
            return out;
        }, null);
    }
}

// Reproduce the precomp layer's transform on a null, so the precomp layer can be
// DELETED rather than left muted in the timeline.
//
// AE composes a layer as  M = T(position) . R(rotation) . S(scale) . T(-anchor),
// and a child parented to N lands at  M_N . M_child. So M_N only has to equal
// M_P: copying position, anchor, scale and rotation across is exact, and the
// null's own 100x100 size never enters the maths.
//
// The trap that broke the first attempt: the transform group exposes BOTH the
// composite "ADBE Position" and the separated "ADBE Position_0/1/2". Writing
// them in sequence let the components overwrite the composite with meaningless
// values, which is what put everything at the wrong place. Exactly one of the
// two is written here, decided by dimensionsSeparated.
function _carryTransform(P, N) {
    try { N.threeDLayer = !!P.threeDLayer; } catch (e) {}

    var src = _transformGroup(P), dst = _transformGroup(N);
    if (!src || !dst) return false;

    var sep = false;
    try { sep = !!src.property("ADBE Position").dimensionsSeparated; } catch (e1) {}

    if (sep) {
        try { dst.property("ADBE Position").dimensionsSeparated = true; } catch (e2) {}
        var comps = ["ADBE Position_0", "ADBE Position_1", "ADBE Position_2"];
        for (var c = 0; c < comps.length; c++) {
            var sc = null, dc = null;
            try { sc = src.property(comps[c]); dc = dst.property(comps[c]); } catch (e3) {}
            if (sc && dc) _copyPropAnimation(sc, dc);
        }
    } else {
        var sp = null, dp = null;
        try { sp = src.property("ADBE Position"); dp = dst.property("ADBE Position"); } catch (e4) {}
        if (sp && dp) _copyPropAnimation(sp, dp);
    }

    // Opacity is deliberately absent: it is not inherited through parenting, so
    // putting it on the carrier would do nothing. It is reported instead.
    var names = ["ADBE Anchor Point", "ADBE Scale", "ADBE Rotate Z"];
    var is3d = false;
    try { is3d = !!P.threeDLayer; } catch (e5) {}
    if (is3d) names = names.concat(["ADBE Rotate X", "ADBE Rotate Y", "ADBE Orientation"]);

    for (var i = 0; i < names.length; i++) {
        var s2 = null, d2 = null;
        try { s2 = src.property(names[i]); d2 = dst.property(names[i]); } catch (e6) { continue; }
        if (s2 && d2) _copyPropAnimation(s2, d2);
    }
    return true;
}

// Animated in any sense that a static copy would lose.
function _transformAnimated(layer) {
    var list = _transformProps(layer);
    for (var i = 0; i < list.length; i++) {
        var p = list[i].prop;
        try { if (p.numKeys > 0) return true; } catch (e) {}
        try { if (p.expression && p.expressionEnabled) return true; } catch (e2) {}
    }
    return false;
}

// Does this layer's transform map its source 1:1 into the parent comp?
function _isIdentityTransform(layer, t) {
    var eps = 0.001;
    var pos = _positionAt(layer, t);
    var anc = _v2(_propAt(layer, "ADBE Anchor Point", t, [0, 0]), [0, 0]);
    var scl = _v2(_propAt(layer, "ADBE Scale", t, [100, 100]), [100, 100]);
    var rot = Number(_propAt(layer, "ADBE Rotate Z", t, 0)) || 0;
    var op  = Number(_propAt(layer, "ADBE Opacity", t, 100));
    if (isNaN(op)) op = 100;

    var is3d = false;
    try { is3d = !!layer.threeDLayer; } catch (e) {}

    return !is3d
        && Math.abs(scl[0] - 100) < eps && Math.abs(scl[1] - 100) < eps
        && Math.abs(rot) < eps
        && Math.abs(op - 100) < eps
        && Math.abs(pos[0] - anc[0]) < eps
        && Math.abs(pos[1] - anc[1]) < eps;
}

// Copy one layer into `comp` and hand back the copy — located by MARKER, never
// by index.
//
// copyToComp() does not document where the copy lands, and assuming index 1 is
// what scrambled the layer order and left most layers unparented: the captured
// references pointed at the wrong layers, so the reorder and the parenting were
// both operating on the wrong things.
//
// Layer.comment is the marker because it is invisible in the timeline, is
// carried by the copy, and is not something a layer's identity depends on. It
// is restored on both sides immediately.
function _copyLayerInto(src, comp) {
    var marker = "__zp_copy_" + (new Date()).getTime() + "_" + Math.floor(Math.random() * 1e9);

    var srcComment = "";
    try { srcComment = String(src.comment || ""); } catch (e) {}
    var tagged = false;
    try { src.comment = marker; tagged = true; } catch (e2) {}

    // Detach in the SOURCE for the duration of the copy.
    //
    // copyToComp() carries the layer's parent link across, and a copy that
    // arrives already parented is a copy whose transform is being read through
    // a link this function never chose — pointing either at a layer in the
    // wrong comp or at a duplicate AE dragged along with it. The caller
    // rebuilds the hierarchy itself, so the inherited link is dead weight at
    // best; at worst every transform applied afterwards is composed with it and
    // the layer lands far outside the canvas, which reads as "the child
    // vanished".
    //
    // setParentWithJump, NOT `parent = null`: the plain setter compensates,
    // rewriting the layer's own position/scale/rotation so it stays put — and
    // this layer lives inside the precomp we are reading FROM, so that would
    // quietly rewrite the source. Jumping leaves every value untouched in both
    // directions, which makes detach-and-restore lossless.
    var srcParent = null;
    try { srcParent = src.parent; } catch (eP) { srcParent = null; }
    if (srcParent) { try { src.setParentWithJump(null); } catch (eP2) {} }

    function restoreSrc() {
        if (srcParent) { try { src.setParentWithJump(srcParent); } catch (eP3) {} }
        if (tagged) { try { src.comment = srcComment; } catch (e4) {} }
    }

    try { src.copyToComp(comp); }
    catch (e3) { restoreSrc(); return null; }

    var found = null;
    for (var i = 1; i <= comp.numLayers; i++) {
        var L = comp.layer(i), c = "";
        try { c = String(L.comment || ""); } catch (e5) { continue; }
        if (c === marker) { found = L; break; }
    }

    restoreSrc();
    if (found)  { try { found.comment = srcComment; } catch (e7) {} }

    // Marker missing means the comment did not survive the copy; fall back to
    // the documented-by-convention position rather than giving up.
    if (!found) { try { found = comp.layer(1); } catch (e8) { found = null; } }
    return found;
}

// Everything about the precomp LAYER that cannot follow its contents out.
//
// To be clear about what this is NOT: effects and masks on the layers INSIDE
// the precomp travel perfectly — copyToComp() brings each layer across whole.
// What is listed here is only what was applied to the precomp layer itself.
//
// Those cannot be redistributed because they act on the FLATTENED result of
// everything inside. Blurring the composite and blurring each layer before
// compositing are different images; the same goes for a mask that clips the
// composite, and for a blend mode or opacity that describes how that composite
// meets the layers below. That is a compositing fact rather than a scripting
// limit — it is the reason precomps exist — so the honest move is to name them.
function _decomposeWarnings(P, S, comp) {
    var w = [];
    function has(group) {
        var g = null;
        try { g = P.property(group); } catch (e) { return false; }
        try { return !!g && g.numProperties > 0; } catch (e2) { return false; }
    }
    if (has("ADBE Effect Parade")) w.push("effects applied TO the precomp layer");
    if (has("ADBE Mask Parade"))   w.push("masks applied TO the precomp layer");
    if (_hasLayerStyles(P))        w.push("layer styles on the precomp layer");

    try { if (P.blendingMode !== BlendingMode.NORMAL) w.push("blend mode"); } catch (e1) {}
    try { if (P.trackMatteType && P.trackMatteType !== TrackMatteType.NO_TRACK_MATTE) w.push("track matte"); } catch (e2) {}
    try { if (P.timeRemapEnabled) w.push("time remapping"); } catch (e3) {}
    try { if (Math.abs(P.stretch - 100) > 0.001) w.push("time stretch"); } catch (e4) {}
    try { if (P.collapseTransformation) w.push("collapse transformations"); } catch (e6) {}
    try {
        var op = Number(_propAt(P, "ADBE Opacity", comp.time, 100));
        if (!isNaN(op) && Math.abs(op - 100) > 0.001) w.push("layer opacity (not inherited by parenting)");
    } catch (e7) {}
    try {
        if (Math.abs(S.frameRate - comp.frameRate) > 0.001) w.push("a different frame rate");
    } catch (e8) {}
    return w;
}

function _layerIndexIn(list, layer) {
    if (!layer) return -1;
    for (var i = 0; i < list.length; i++) {
        if (list[i].index === layer.index) return i;
    }
    return -1;
}

// Track mattes, re-pointed at the copies.
//
// Two eras of the API, and both need handling:
//
//   AE 23+     the matte is an EXPLICIT layer reference (trackMatteLayer). A
//              copy still points at the layer inside the precomp, or at nothing,
//              so it has to be re-linked to the corresponding copy by hand.
//   older AE   the matte is implicit — whatever layer sits directly above. The
//              reordering above already reproduces that, so only the type needs
//              setting.
//
// The video switch is restored last and separately. AE turns a matte layer's
// video off when it becomes a matte, and flips it as mattes are assigned, so
// copying the original's `enabled` beforehand would just be overwritten.
function _restoreTrackMattes(inner, copies) {
    var res = { linked: 0, failed: 0 };
    var i;

    for (i = 0; i < copies.length; i++) {
        if (!copies[i]) continue;
        var o = inner[i], c = copies[i];

        var tt = null;
        try { tt = o.trackMatteType; } catch (e1) { tt = null; }
        if (tt === null || tt === undefined) continue;

        var noMatte = false;
        try { noMatte = (tt === TrackMatteType.NO_TRACK_MATTE); } catch (e2) {}
        if (noMatte) continue;

        // Explicit reference first, where the version offers one.
        var ml = null;
        try { ml = o.trackMatteLayer; } catch (e3) { ml = null; }
        var mi = _layerIndexIn(inner, ml);

        if (mi >= 0 && copies[mi]) {
            var ok = false;
            try { c.setTrackMatte(copies[mi], tt); ok = true; } catch (e4) {}
            if (!ok) {
                try { c.trackMatteLayer = copies[mi]; c.trackMatteType = tt; ok = true; } catch (e5) {}
            }
            if (ok) { res.linked++; continue; }
            res.failed++;
            continue;
        }

        // No explicit reference: adjacency carries it.
        try { c.trackMatteType = tt; res.linked++; } catch (e6) { res.failed++; }
    }

    // Final pass so the switches end up as they were inside the precomp.
    for (i = 0; i < copies.length; i++) {
        if (!copies[i]) continue;
        try { copies[i].enabled = inner[i].enabled; } catch (e7) {}
    }
    return res;
}

function zae_decompose(params) {
    try {
        params = params || {};
        // Optional: after lifting the layers out, remove the now-orphaned precomp
        // item from the Project panel — but only when nothing else still uses it.
        var srcDel = !!params.deleteSource;

        var comp = app.project ? app.project.activeItem : null;
        if (!(comp instanceof CompItem)) return _result(false, "Open a composition first.");

        var sel = comp.selectedLayers;
        if (!sel || !sel.length) return _result(false, "Select a precomp layer.");

        // Snapshot the targets before anything is added to the comp.
        var targets = [], i;
        for (i = 0; i < sel.length; i++) {
            var src = null;
            try { src = sel[i].source; } catch (e) { src = null; }
            if (src && (src instanceof CompItem)) targets.push(sel[i]);
        }
        if (!targets.length) {
            return _result(false, "No precomp in the selection. Select a layer whose source is a composition.");
        }

        var t = 0;
        try { t = comp.time; } catch (eT) {}

        app.beginUndoGroup("ZeusPack: Decompose");
        var totalOut = 0, done = [], warned = {}, carriers = [], empties = [];
        var mattes = 0, matteFails = 0, baked = 0, bakeStops = {};
        var shiftedAny = 0, clippedTotal = 0;
        var reparented = {};   // names of the precomp layers' parents, for the message
        var sources = {};   // precomp source id -> CompItem, for optional removal
        try {
            for (var n = 0; n < targets.length; n++) {
                var P = targets[n];
                var S = P.source;
                var pname = String(P.name || "");
                // The precomp layer's own parent. Everything below — the bake,
                // the carrier, the identity case — reproduces P's LOCAL
                // transform, i.e. P relative to this parent. So the result has
                // to end up under the same parent, or a precomp parented to a
                // moved/scaled null came out displaced by that null's transform.
                var Ppar = null;
                try { Ppar = P.parent; } catch (ePar) { Ppar = null; }

                var inner = [];
                for (i = 1; i <= S.numLayers; i++) inner.push(S.layer(i));
                if (!inner.length) { empties.push(pname); continue; }

                var w = _decomposeWarnings(P, S, comp);
                for (i = 0; i < w.length; i++) warned[w[i]] = true;

                // Pick the transform carrier.
                var identity = _isIdentityTransform(P, t) && !_transformAnimated(P);
                var animated = _transformAnimated(P);

                // Copy TOP-DOWN, moving each copy into place immediately.
                //
                // Nothing here assumes where copyToComp drops the copy: it is
                // located by a marker (below) and moved straight to just above
                // P. Because each moveBefore() inserts directly above P, walking
                // top-to-bottom rebuilds the original stacking exactly, and no
                // index arithmetic compounds across iterations.
                var copies = [];
                for (i = 0; i < inner.length; i++) {
                    var made = _copyLayerInto(inner[i], comp);
                    copies[i] = made;
                    if (made) { try { made.moveBefore(P); } catch (eO) {} }
                }

                // ── Rebase precomp time onto comp time ───────────────────────
                // Everything inside a precomp is timed in PRECOMP time, and the
                // precomp layer's startTime is the offset that maps it onto this
                // comp's timeline. copyToComp brings keyframes across at their
                // raw precomp times, so a precomp dragged to 2s used to dump its
                // contents back at 0s.
                //
                // Setting startTime slides the whole layer bar, so each copy's
                // own trim rides along and only the offset changes.
                //
                // Time stretch and time remapping on the precomp layer are NOT
                // covered by a single offset — they rescale time rather than
                // shift it — so those stay in the warnings. The shift still puts
                // the start in the right place, which beats leaving everything
                // at zero.
                var shift = 0;
                try { shift = Number(P.startTime) || 0; } catch (eSh) {}
                if (shift) {
                    for (i = 0; i < copies.length; i++) {
                        if (!copies[i]) continue;
                        try {
                            copies[i].startTime = (Number(inner[i].startTime) || 0) + shift;
                        } catch (eSh2) {}
                    }
                }

                // Clip to the precomp layer's own trim. Content past either end
                // was hidden by the precomp layer before, so letting it show now
                // would not be "keeping them where they looked". Out before in:
                // the two must never cross mid-write.
                var pin = 0, pout = 0, haveTrim = false;
                try {
                    pin = Number(P.inPoint); pout = Number(P.outPoint);
                    haveTrim = !isNaN(pin) && !isNaN(pout);
                } catch (eTr) {}
                var clipped = 0;
                if (haveTrim) {
                    for (i = 0; i < copies.length; i++) {
                        if (!copies[i]) continue;
                        var cl = copies[i], cin = 0, cout = 0, did = false;
                        try { cin = Number(cl.inPoint); cout = Number(cl.outPoint); }
                        catch (eTr2) { continue; }
                        // No overlap at all: the layer was never visible through
                        // this precomp. Trimming it to nothing is not
                        // expressible, so leave it and let the count report it.
                        if (cout <= pin || cin >= pout) continue;
                        try { if (cout > pout) { cl.outPoint = pout; did = true; } } catch (eTr3) {}
                        try { if (cin  < pin)  { cl.inPoint  = pin;  did = true; } } catch (eTr4) {}
                        if (did) clipped++;
                    }
                }

                // Every copy starts from a known state: unparented.
                //
                // Belt and braces with the detach in _copyLayerInto. A copy that
                // still carried a link would be composed through it AND through
                // whatever is applied below — and a root is never told to clear
                // its parent, so an inherited one would survive the whole
                // operation and put the layer nowhere near where it belonged.
                // Jump, so clearing a link cannot rewrite the values it holds.
                for (i = 0; i < copies.length; i++) {
                    if (!copies[i]) continue;
                    try {
                        if (copies[i].parent) copies[i].setParentWithJump(null);
                    } catch (eC) {}

                    // ...and visible in the timeline.
                    //
                    // shy travels with the copy, and a shy layer is not DRAWN in
                    // the timeline of a comp that has Hide Shy Layers switched
                    // on — which is indistinguishable from a layer that never
                    // arrived. An older build of the Group tool set shy on every
                    // layer it parented to a null AND switched hideShyLayers on
                    // for the comp; that code is gone, but the flags it wrote are
                    // still in people's projects. Group a set, precomp it, then
                    // Decompose it and the children came out invisible.
                    //
                    // Cleared rather than preserved because extracting a layer is
                    // an explicit request to see it here. Nothing else in the
                    // panel writes shy any more, so there is no hidden state left
                    // to respect.
                    try { copies[i].shy = false; } catch (eSy) {}
                }

                // Rebuild parenting INSIDE the extracted set first. A layer
                // parented to another extracted layer keeps that relationship
                // and inherits the correction through it, so only the ROOTS need
                // the precomp transform applied to them.
                var roots = [];
                for (i = 0; i < copies.length; i++) {
                    if (!copies[i]) continue;
                    var op = null;
                    try { op = inner[i].parent; } catch (eP) { op = null; }
                    var pi = _layerIndexIn(inner, op);
                    if (pi >= 0 && copies[pi]) {
                        try { copies[i].setParentWithJump(copies[pi]); } catch (eJ) {}
                    } else {
                        roots.push(copies[i]);
                    }
                    totalOut++;
                }

                // Now apply the precomp layer's transform to those roots.
                //
                // Preferred: BAKE it into their own values, which leaves nothing
                // behind at all. A null is only built when baking cannot be
                // exact — an animated precomp transform, a 3D precomp layer, or
                // a shear — and the reason is reported rather than guessed at.
                var carrier = null, bakeStop = "";
                if (!identity) {
                    var is3dP = false;
                    try { is3dP = !!P.threeDLayer; } catch (e3d) {}

                    if (animated)      bakeStop = "the precomp layer's transform is animated";
                    else if (is3dP)    bakeStop = "the precomp layer is 3D";
                    else {
                        var info = _bakeInfo(P, t);
                        for (i = 0; i < roots.length && !bakeStop; i++) {
                            bakeStop = _bakeBlocker(info, roots[i]);
                        }
                        if (!bakeStop) {
                            for (i = 0; i < roots.length; i++) _bakeLayer(info, roots[i]);
                            baked++;
                        }
                    }

                    if (bakeStop) {
                        carrier = comp.layers.addNull(comp.duration);
                        try { carrier.name = pname + " Transform"; } catch (eN) {}
                        _carryTransform(P, carrier);
                        for (i = 0; i < roots.length; i++) {
                            try { roots[i].setParentWithJump(carrier); } catch (eK) {}
                        }
                        bakeStops[bakeStop] = true;
                    }
                }

                // Hang the result off P's parent. Jump, not `parent =`: the
                // values written above are already in that parent's space (they
                // are P's local transform composed onto the roots), so a
                // compensating parent would cancel exactly what was just baked.
                if (Ppar) {
                    if (carrier) {
                        try { carrier.setParentWithJump(Ppar); } catch (eCP) {}
                    } else {
                        for (i = 0; i < roots.length; i++) {
                            try { roots[i].setParentWithJump(Ppar); } catch (eRP) {}
                        }
                    }
                    reparented[String(Ppar.name || "")] = true;
                }

                if (shift) shiftedAny++;
                clippedTotal += clipped;

                var tm = _restoreTrackMattes(inner, copies);
                mattes += tm.linked;
                matteFails += tm.failed;

                // Drop the carrier into the slot the precomp layer occupied, so
                // the extracted block stays contiguous above it.
                if (carrier) {
                    try { carrier.moveBefore(P); } catch (eM) {}
                    carriers.push(carrier.name);
                }
                try { P.remove(); } catch (eD) {}
                try { if (S && S.id != null) sources[S.id] = S; } catch (eSrc) {}
                done.push(pname);
            }
        } finally {
            app.endUndoGroup();
        }

        if (!done.length) {
            return _result(false, empties.length
                ? "Nothing to extract: " + empties.join(", ") + " has no layers."
                : "Nothing was extracted.");
        }

        // Optionally remove the source precomps from the project. Only when a
        // source is used nowhere else — deleting one still referenced by another
        // comp would break that comp, so those are kept and reported.
        var removedSrc = [], keptSrc = [];
        if (srcDel) {
            app.beginUndoGroup("ZeusPack: remove decomposed precomps");
            try {
                for (var sid in sources) {
                    if (!sources.hasOwnProperty(sid)) continue;
                    var S2 = sources[sid], snm = "";
                    try { snm = String(S2.name || ""); } catch (eNm) {}
                    var used = 1;   // assume used on any read failure — never delete blindly
                    try { used = (S2.usedIn && S2.usedIn.length) ? S2.usedIn.length : 0; } catch (eU) { used = 1; }
                    if (used === 0) {
                        try { S2.remove(); removedSrc.push(snm); } catch (eR) { keptSrc.push(snm); }
                    } else {
                        keptSrc.push(snm);
                    }
                }
            } finally { app.endUndoGroup(); }
        }

        var msg = "Decomposed " + done.join(", ") + ": " + totalOut + " layer"
                + (totalOut === 1 ? "" : "s") + " lifted out in their original order";
        if (mattes)     msg += ", " + mattes + " track matte" + (mattes === 1 ? "" : "s") + " relinked";
        if (matteFails) msg += ", " + matteFails + " track matte" + (matteFails === 1 ? "" : "s") + " could not be relinked";
        if (shiftedAny) {
            msg += ", shifted onto the precomp layer's own start time";
        }
        if (clippedTotal) {
            msg += ", " + clippedTotal + " layer" + (clippedTotal === 1 ? "" : "s")
                 + " trimmed to the precomp layer's in/out range";
        }
        msg += "; precomp layer deleted";
        if (baked) {
            msg += ", its transform baked into the layers (nothing left behind)";
        }
        if (carriers.length) {
            var stops = [];
            for (var bs in bakeStops) if (bakeStops.hasOwnProperty(bs)) stops.push(bs);
            msg += ", but " + carriers.join(", ") + " had to stay as a transform carrier"
                 + (stops.length ? " because " + stops.join("; ") : "")
                 + "; baking it into the layers would not have been exact";
        }
        if (!baked && !carriers.length) msg += ", no transform to carry";
        var parNames = [];
        for (var pn in reparented) if (reparented.hasOwnProperty(pn)) parNames.push(pn);
        if (parNames.length) msg += ", kept under the precomp layer's parent (" + parNames.join(", ") + ")";
        if (empties.length) msg += "; skipped (empty): " + empties.join(", ");

        var wlist = [];
        for (var k in warned) if (warned.hasOwnProperty(k)) wlist.push(k);
        if (wlist.length) {
            msg += ". Effects and masks on the layers INSIDE came across intact"
                 + ", but these were applied TO the precomp layer and could not follow: "
                 + wlist.join(", ")
                 + ". They act on the flattened result of everything inside, which has no"
                 + " per-layer equivalent (blurring each layer is not the same as blurring"
                 + " the composite). Re-apply by hand, or undo if the render changed.";
        } else {
            msg += ". Nothing was left behind: the precomp layer had no effects, masks or"
                 + " blend mode of its own.";
        }

        if (srcDel) {
            if (removedSrc.length) {
                msg += ". Removed from the project: " + removedSrc.join(", ");
            }
            if (keptSrc.length) {
                msg += ". Kept in the project (still used elsewhere): " + keptSrc.join(", ");
            }
        }

        return _result(true, msg, {
            precomps: done, layers: totalOut, carriers: carriers,
            empty: empties, notCarried: wlist,
            trackMattes: mattes, trackMattesFailed: matteFails, baked: baked,
            timeShifted: shiftedAny, trimmed: clippedTotal,
            sourcesRemoved: removedSrc, sourcesKept: keptSrc
        });
    } catch (e) {
        try { app.endUndoGroup(); } catch (e9) {}
        return _result(false, "Exception: " + e.toString());
    }
}

// ── Follow Path ──────────────────────────────────────────────────────────────
// Make one selected layer (the object) travel along a path drawn on the other
// selected layer (a mask, or a shape-layer path). Real Position keyframes are
// written that trace the path (like AE's "paste mask path to Position", but in
// correct comp/parent space), so the motion lives directly on the layer's
// Position path — Rove Across Time and the other keyframe assistants just work,
// no expression and no bake step. With orient on, native Auto-Orient ▸ Along
// Path faces the object down its motion path. 2D only.

// Backslash/quote-safe for embedding a name inside an expression string literal.
function _escExpr(s) { return String(s).replace(/\\/g, "\\\\").replace(/"/g, '\\"'); }

// Walk a shape's Contents for the first path, returning the expression fragment
// (content("Group").content("Path").path) and a label, or null.
function _findShapePathChain(group, names) {
    var n = 0; try { n = group.numProperties; } catch (e) { return null; }
    for (var i = 1; i <= n; i++) {
        var pr = null; try { pr = group.property(i); } catch (e2) { continue; }
        if (!pr) continue;
        var mn = "", nm = "";
        try { mn = String(pr.matchName || ""); } catch (e3) {}
        try { nm = String(pr.name || ""); } catch (e4) {}
        if (mn === "ADBE Vector Shape - Group") {
            var chain = names.concat([nm]), parts = [];
            // Joined with "." so it reads content("A").content("B").path when
            // appended after L. — a missing dot silently breaks the expression.
            for (var k = 0; k < chain.length; k++) parts.push('content("' + _escExpr(chain[k]) + '")');
            return { ref: parts.join(".") + ".path", label: nm };
        }
        if (mn === "ADBE Vector Group") {
            var sub = null; try { sub = pr.property("ADBE Vectors Group"); } catch (e5) {}
            var found = sub ? _findShapePathChain(sub, names.concat([nm])) : null;
            if (found) return found;
        }
    }
    return null;
}

// A referenceable path on a layer: prefer a mask, then a shape path. `ref` is the
// expression fragment AFTER thisComp.layer("X").
function _layerPathInfo(layer) {
    try {
        var mg = layer.property("ADBE Mask Parade");
        if (mg && mg.numProperties > 0) {
            var m = mg.property(1);
            return { ref: 'mask("' + _escExpr(m.name) + '").maskPath', label: String(m.name || "Mask 1"), hasMask: true };
        }
    } catch (e) {}
    try {
        var root = layer.property("ADBE Root Vectors Group");
        if (root && root.numProperties > 0) {
            var f = _findShapePathChain(root, []);
            if (f) return { ref: f.ref, label: f.label, hasMask: false };
        }
    } catch (e2) {}
    return null;
}

function zae_followPath(params) {
    try {
        params = params || {};
        var orient = !!params.orient;

        var comp = app.project ? app.project.activeItem : null;
        if (!(comp instanceof CompItem)) return _result(false, "Open a composition first.");

        var sel = comp.selectedLayers || [];
        if (sel.length !== 2) {
            return _result(false, "Select exactly two layers: the object to move, and the layer holding the path.");
        }

        var a = sel[0], b = sel[1];
        var pa = _layerPathInfo(a), pb = _layerPathInfo(b);
        var pathLayer, objLayer, pinfo;
        if (pa && !pb)      { pathLayer = a; objLayer = b; pinfo = pa; }
        else if (pb && !pa) { pathLayer = b; objLayer = a; pinfo = pb; }
        else if (pa && pb) {
            // Both have a path — a mask is the deliberate "guide", so prefer it.
            if (pa.hasMask && !pb.hasMask)      { pathLayer = a; objLayer = b; pinfo = pa; }
            else if (pb.hasMask && !pa.hasMask) { pathLayer = b; objLayer = a; pinfo = pb; }
            // Same kind on both (two shape paths, or two masks): AE gives no click
            // order, only stacking order, so use it — TOP selected layer = object,
            // BOTTOM = path. sel[0] is the topmost selected layer.
            else { objLayer = a; pathLayer = b; pinfo = pb; }
        } else {
            return _result(false, "Neither selected layer has a path. Draw a line with the pen tool on the path layer first.");
        }

        // 2D only: a path point is [x,y], which a 3D Position cannot take.
        var is3d = false; try { is3d = !!objLayer.threeDLayer; } catch (e3d) {}
        if (is3d) return _result(false, "The object layer is 3D. Follow Path is 2D only — turn off the layer's 3D switch.");

        var LN = _escExpr(String(pathLayer.name || ""));
        var REF = pinfo.ref;

        // Time range for the traced keyframes. A work area the user has narrowed
        // below the full comp is taken as an explicit choice; otherwise trace 2
        // seconds from the current time (matching AE's own path-paste default),
        // clamped to the comp. If that leaves no room, fall back to the whole comp.
        var t0, t1, full = comp.duration, fd = comp.frameDuration;
        if (comp.workAreaDuration < full - fd * 0.5) {
            t0 = comp.workAreaStart; t1 = t0 + comp.workAreaDuration;
        } else {
            t0 = comp.time; t1 = Math.min(full, t0 + 2);
        }
        if (t1 - t0 < fd) { t0 = 0; t1 = full; }

        // How many keyframes trace the path. Scaled to the mask's vertex count
        // when we can read it (more verts, more samples), else a sane default.
        // Kept sparse enough to edit and rove, dense enough to hug the curve;
        // spatial auto-bezier smooths between samples.
        var verts = 0;
        try {
            if (pinfo.hasMask) {
                var mp = pathLayer.property("ADBE Mask Parade").property(1).property("ADBE Mask Shape");
                verts = mp.value.vertices.length;
            }
        } catch (eV) {}
        var N = verts ? verts * 3 : 32;
        if (N < 12) N = 12; if (N > 90) N = 90;

        // Sample the path in correct comp/parent space by driving Position with a
        // throwaway expression (time → path parameter), reading valueAtTime, then
        // clearing it. This gets toComp/fromComp handling for free, unlike AE's
        // native path-paste which dumps raw layer-space vertex coords.
        var sampleExpr =
            "try{\n" +
            "  var L=thisComp.layer(\"" + LN + "\");\n" +
            "  var pth=L." + REF + ";\n" +
            "  var s=linear(time," + t0 + "," + t1 + ",0,1);\n" +
            "  s=Math.max(0,Math.min(1,s));\n" +
            "  var cp=L.toComp(pth.pointOnPath(s,time));\n" +
            "  (thisLayer.hasParent)?thisLayer.parent.fromComp(cp):cp;\n" +
            "}catch(err){ value }";

        var tg = objLayer.property("ADBE Transform Group");
        var pos = tg.property("ADBE Position");

        app.beginUndoGroup("ZeusPack: Follow Path");
        var oriented = false;
        try {
            // Sample the path in comp space via the throwaway expression, then drop it.
            var times = [], pv = [], i, t;
            pos.expression = sampleExpr;
            for (i = 0; i <= N; i++) {
                t = (i === N) ? t1 : (t0 + (t1 - t0) * i / N);
                times.push(t);
                pv.push(pos.valueAtTime(t, false));
            }
            pos.expression = "";                       // drop the sampling helper
            while (pos.numKeys > 0) pos.removeKey(1);   // clean slate
            for (i = 0; i < times.length; i++) pos.setValueAtTime(times[i], pv[i]);
            for (i = 1; i <= pos.numKeys; i++) {
                try { pos.setSpatialAutoBezierAtKey(i, true); } catch (eB) {}
            }

            // Clear any Rotate Z expression left by an older Follow Path version so
            // it can't fight Auto-Orient (only ours, which referenced the slider).
            try {
                var rz = tg.property("ADBE Rotate Z");
                if (rz.expressionEnabled && String(rz.expression).indexOf("Follow Path") >= 0) rz.expression = "";
            } catch (eRz) {}

            if (orient) {
                try { objLayer.autoOrient = AutoOrientType.ALONG_PATH; oriented = true; } catch (eAO) {}
            }

            // Remove any leftover "Follow Path" slider from the old expression flow.
            try {
                var par = objLayer.property("ADBE Effect Parade");
                for (var ep = par.numProperties; ep >= 1; ep--) {
                    if (String(par.property(ep).name) === "Follow Path") par.property(ep).remove();
                }
            } catch (eFx) {}
        } catch (eW) {
            // Don't leave the sampling helper behind; the undo group reverts the rest.
            try { pos.expression = ""; } catch (eR2) {}
            throw eW;
        } finally {
            app.endUndoGroup();
        }

        var msg = "Follow Path: wrote " + times.length + " Position keyframes on \""
                + String(objLayer.name) + "\" tracing \"" + String(pathLayer.name) + "\""
                + (oriented ? ", Auto-Orient ▸ Along Path ON" : "")
                + ". Edit on the motion path, or select the middle keyframes ▸ Rove Across Time.";
        return _result(true, msg, {
            object: String(objLayer.name), path: String(pathLayer.name),
            pathKind: pinfo.hasMask ? "mask" : "shape", keys: times.length, oriented: oriented
        });
    } catch (e) {
        try { app.endUndoGroup(); } catch (e2) {}
        return _result(false, "Exception: " + e.toString());
    }
}

// ── Separate shape content ────────────────────────────────────────────────────
// Move the selected shape groups out of their shape layer into NEW shape
// layer(s), keeping their look and position. Each new layer is a duplicate of
// the source (so it inherits the exact same layer transform), then each layer
// keeps only its share of the content: no coordinate math, position is exact.
// Groups nested inside other groups work too — the copy keeps the parent
// group(s) as a wrapper (their transform, fills, strokes and operators), so a
// nested group still renders exactly as it did.

var _VGROUP = "ADBE Vector Group";
var _VROOT  = "ADBE Root Vectors Group";
function _mnOf(p) { try { return String(p.matchName || ""); } catch (e) { return ""; } }
function _isIndexed(p) { try { return p.propertyType === PropertyType.INDEXED_GROUP; } catch (e) { return false; } }

// Resolve a selected property to its shape "unit": the nearest Vector Group at
// or above it (selecting a Fill or a Transform value inside "Group 2" means
// Group 2). Returns { layer, path, key } where path is the propertyIndex chain
// from the layer's Contents down to that group, or null for anything outside a
// shape group. Compares matchName, not object identity, because parentProperty
// hands back a fresh wrapper each call.
function _shapeUnitOf(pr) {
    var cur = pr, grp = null, guard = 0;
    while (cur && guard++ < 128) {
        var mn = _mnOf(cur);
        if (mn === _VROOT) break;
        if (!grp && mn === _VGROUP) grp = cur;
        var par = null; try { par = cur.parentProperty; } catch (e) { par = null; }
        if (!par) return null;               // reached the layer: not shape content
        cur = par;
    }
    if (!grp || !cur || _mnOf(cur) !== _VROOT) return null;
    var path = [], n = grp; guard = 0;
    while (n && guard++ < 128 && _mnOf(n) !== _VROOT) {
        var pi = 0; try { pi = n.propertyIndex; } catch (eI) {}
        if (!pi) return null;
        path.unshift(pi);
        try { n = n.parentProperty; } catch (eP) { return null; }
    }
    var layer = null; try { layer = cur.parentProperty; } catch (eL) {}
    if (!layer) return null;
    return { layer: layer, path: path, key: path.join("/") };
}

// Gather the selected shape units, bucketed per layer:
//   [{ layer, units: [{path, key}] }]  in document order.
// AE also reports the PARENT groups of a selected property in
// selectedProperties, so when one unit sits inside another the deepest wins —
// selecting nested "Group 2" means Group 2, not its parent Group 1.
function _collectShapeUnits(comp) {
    var props = comp.selectedProperties || [], byLayer = {}, order = [], j, i;
    for (j = 0; j < props.length; j++) {
        var u = _shapeUnitOf(props[j]);
        if (!u) continue;
        var li = 0; try { li = u.layer.index; } catch (eX) {}
        if (!li) continue;
        if (!byLayer[li]) { byLayer[li] = { layer: u.layer, units: [], seen: {} }; order.push(li); }
        var rec = byLayer[li];
        if (!rec.seen[u.key]) { rec.seen[u.key] = 1; rec.units.push({ path: u.path, key: u.key }); }
    }
    var out = [];
    for (i = 0; i < order.length; i++) {
        var r = byLayer[order[i]], kept = [], a, b;
        for (a = 0; a < r.units.length; a++) {
            var isAnc = false;
            for (b = 0; b < r.units.length; b++) {
                if (a !== b && r.units[b].key.indexOf(r.units[a].key + "/") === 0) { isAnc = true; break; }
            }
            if (!isAnc) kept.push(r.units[a]);
        }
        kept.sort(_cmpPath);
        out.push({ layer: r.layer, units: kept });
    }
    return out;
}
function _cmpPath(x, y) {
    var a = x.path, b = y.path, n = Math.min(a.length, b.length);
    for (var i = 0; i < n; i++) { if (a[i] !== b[i]) return a[i] - b[i]; }
    return a.length - b.length;
}
function _propAtPath(root, path) {
    var p = root;
    for (var i = 0; i < path.length && p; i++) { try { p = p.property(path[i]); } catch (e) { return null; } }
    return p;
}

// A keep-plan for a set of units: unit keys are kept whole, ancestor keys are
// descended into, and everything else is judged by _planOf.
function _buildPlan(units) {
    var plan = { unit: {}, anc: {} };
    for (var i = 0; i < units.length; i++) {
        plan.unit[units[i].key] = 1;
        var p = units[i].path, k = "";
        for (var d = 0; d < p.length - 1; d++) { k = k ? k + "/" + p[d] : String(p[d]); plan.anc[k] = 1; }
    }
    return plan;
}
// What to do with a child at `key`: "unit" keep whole, "anc" descend, "keep"
// leave untouched, "drop" remove. Inside an ancestor's Contents, other paths
// and groups are dropped (they're the content left behind) while fills,
// strokes and path operators stay — they shape how the unit renders. Named
// children of an ancestor group (its Transform, Blend Mode) are always kept.
function _planOf(plan, key, child, parentIndexed) {
    if (plan.unit[key]) return "unit";
    if (plan.anc[key])  return "anc";
    if (!parentIndexed) return "keep";
    var mn = _mnOf(child);
    if (mn === _VGROUP || mn.indexOf("ADBE Vector Shape") === 0) return "drop";
    return "keep";
}
// Prune a container in place so only what `plan` keeps survives (high to low,
// so indices stay valid while removing).
function _pruneTo(container, prefix, plan) {
    var indexed = _isIndexed(container);
    for (var k = container.numProperties; k >= 1; k--) {
        var ch = null; try { ch = container.property(k); } catch (e1) {}
        if (!ch) continue;
        var key = prefix ? prefix + "/" + k : String(k);
        var what = _planOf(plan, key, ch, indexed);
        if (what === "drop") { try { ch.remove(); } catch (e2) {} }
        else if (what === "anc") _pruneTo(ch, key, plan);
    }
}
// Remove the given units from a layer's Contents. Reverse document order, so
// removing one never shifts the index of another still to be removed (units
// never contain each other once collected).
function _removeUnits(root, units) {
    var list = units.slice(0); list.sort(_cmpPath);
    for (var i = list.length - 1; i >= 0; i--) {
        var p = _propAtPath(root, list[i].path);
        if (p) { try { p.remove(); } catch (e) {} }
    }
}
// Shift a 2D position property by (dx, dy), keyframes included.
function _offsetPos(prop, dx, dy) {
    if (!prop || (!dx && !dy)) return;
    try {
        if (prop.numKeys > 0) {
            for (var k = 1; k <= prop.numKeys; k++) {
                var v = prop.keyValue(k);
                prop.setValueAtKey(k, [v[0] + dx, v[1] + dy].concat(v.length > 2 ? [v[2]] : []));
            }
        } else {
            var c = prop.value;
            prop.setValue([c[0] + dx, c[1] + dy].concat(c.length > 2 ? [c[2]] : []));
        }
    } catch (e) {}
}
function _groupPosProp(grp) {
    try { return grp.property("ADBE Vector Transform Group").property("ADBE Vector Position"); }
    catch (e) { return null; }
}

// Add `delta` to a property's value — to every keyframe when it is animated,
// so the motion keeps its shape and just moves. Scalars take delta[0]. Returns
// false (having changed nothing it could detect) when the property refuses.
function _shiftValue(prop, delta) {
    if (!prop) return false;
    function add(v) {
        if (typeof v === "number") return v + (Number(delta[0]) || 0);
        var out = [];
        for (var d = 0; d < v.length; d++) out.push(v[d] + (d < delta.length ? (Number(delta[d]) || 0) : 0));
        return out;
    }
    try {
        var n = prop.numKeys;
        if (n > 0) {
            for (var k = 1; k <= n; k++) prop.setValueAtKey(k, add(prop.keyValue(k)));
        } else {
            prop.setValue(add(prop.value));
        }
        return true;
    } catch (e) { return false; }
}

function _hasExpr(p) {
    try { return !!(p && p.expressionEnabled && p.expression); } catch (e) { return false; }
}

// Move a layer's anchor point to the centre of its rendered content, and shift
// Position by the same amount (through the layer's scale + Z rotation) so the
// layer doesn't move. 2D only — a 3D layer is left untouched.
//
// Keyframed Anchor/Position are shifted key by key, and separated Position
// dimensions are shifted per axis. The old version set the anchor first and
// then called setValue on Position, which THROWS on a keyframed or separated
// Position — leaving the anchor moved and the layer visibly jumped.
// The compensation is a constant only while Scale and Rotation are static, so
// an animated (or expression-driven) scale/rotation, or an expression on the
// anchor/position, is refused rather than half-applied.
function _centerAnchorOnContent(layer, t) {
    try {
        if (layer.threeDLayer) return false;
        var r = layer.sourceRectAtTime(t, false);
        if (!r || !r.width || !r.height) return false;
        var tg = layer.property("ADBE Transform Group");
        var ap = tg.property("ADBE Anchor Point");
        var pp = tg.property("ADBE Position");
        var sp = tg.property("ADBE Scale");
        var rp = tg.property("ADBE Rotate Z");
        if (sp.numKeys > 0 || rp.numKeys > 0 || _hasExpr(sp) || _hasExpr(rp)) return false;
        if (_hasExpr(ap) || _hasExpr(pp)) return false;

        var sep = false;
        try { sep = !!pp.dimensionsSeparated; } catch (eS) {}
        var px = sep ? tg.property("ADBE Position_0") : null;
        var py = sep ? tg.property("ADBE Position_1") : null;
        if (sep && (_hasExpr(px) || _hasExpr(py))) return false;

        var A = ap.valueAtTime(t, false);
        var S = sp.value;
        var R = rp.value;
        var cx = r.left + r.width / 2, cy = r.top + r.height / 2;
        var ddx = cx - A[0], ddy = cy - A[1];
        var ox = ddx * (S[0] / 100), oy = ddy * (S[1] / 100);
        var rad = R * Math.PI / 180, cs = Math.cos(rad), sn = Math.sin(rad);
        var mx = ox * cs - oy * sn, my = ox * sn + oy * cs;

        // Position first; if it refuses, nothing has moved yet.
        if (sep) {
            if (!_shiftValue(px, [mx])) return false;
            if (!_shiftValue(py, [my])) { _shiftValue(px, [-mx]); return false; }
        } else if (!_shiftValue(pp, [mx, my])) {
            return false;
        }
        if (!_shiftValue(ap, [ddx, ddy])) {
            // Put Position back so the layer is exactly as it was.
            if (sep) { _shiftValue(px, [-mx]); _shiftValue(py, [-my]); }
            else _shiftValue(pp, [-mx, -my]);
            return false;
        }
        return true;
    } catch (e) { return false; }
}

// A Contents item that draws something: a group or a path. Everything else at
// that level (Fill, Stroke, Trim Paths, Repeater, Merge Paths…) is an operator
// that only shapes how the drawable items above it render.
function _isDrawable(p) {
    var mn = _mnOf(p);
    return mn === _VGROUP || mn.indexOf("ADBE Vector Shape") === 0;
}

// Where a separated batch has to sit relative to the source layer to keep the
// draw order it had inside Contents (index 1 draws on top).
//   "above"  nothing that stays behind drew above it
//   "below"  nothing that stays behind drew below it
//   "mixed"  it sat between items that stay: one layer cannot sit in the
//            middle of another, so it goes above and the caller says so.
//
// Checked at EVERY level of the unit's path, not just the top one. A nested
// group is ordered against its siblings inside the same parent too: with
// Group 1[In A, In B], In B drew under In A, and comparing only top-level
// groups (both "Group 1") put it on top. A sibling counts as staying unless it
// is itself one of the units being moved off the layer; the unit's own
// ancestors are the wrappers it came out of and are not compared.
// `movingKeys` = { "1/2/3": true, … } for every unit leaving the layer.
function _sepPlacement(root, batch, movingKeys) {
    var anyAbove = false, anyBelow = false;
    for (var b = 0; b < batch.length; b++) {
        var path = batch[b].path, container = root;
        for (var lv = 0; lv < path.length && container; lv += 2) {
            var own = path[lv], prefix = path.slice(0, lv);
            var n = 0; try { n = container.numProperties; } catch (e) { n = 0; }
            for (var k = 1; k <= n; k++) {
                if (k === own) continue;
                var sib = null; try { sib = container.property(k); } catch (e2) { continue; }
                if (!sib || !_isDrawable(sib)) continue;
                if (movingKeys[prefix.concat([k]).join("/")]) continue;   // leaving too
                if (k < own) anyAbove = true; else anyBelow = true;
            }
            // Down into this level's group: its Contents is path[lv + 1].
            if (lv + 1 >= path.length) break;
            var grp = null;
            try { grp = container.property(own); container = grp ? grp.property(path[lv + 1]) : null; }
            catch (e3) { container = null; }
        }
    }
    if (!anyAbove) return "above";
    if (!anyBelow) return "below";
    return "mixed";
}

// The selected group IS the whole layer (the only drawable item at its level,
// typically "Group 1" holding every shape with a shared Fill at root). There is
// nothing to split it FROM, so split what is inside it instead: walk down
// through single-child groups to the first level with two or more drawable
// items, and return those as the units, in document order. null when there is
// no such level.
function _drillUnits(root, unit) {
    var path = unit.path.slice(0), g = _propAtPath(root, path), guard = 0;
    while (g && _mnOf(g) === _VGROUP && guard++ < 16) {
        var contents = null, ci = 0;
        try { contents = g.property("ADBE Vectors Group"); ci = contents.propertyIndex; } catch (e) { return null; }
        if (!contents || !ci) return null;
        var kids = [], k;
        for (k = 1; k <= contents.numProperties; k++) if (_isDrawable(contents.property(k))) kids.push(k);
        if (kids.length >= 2) {
            var units = [];
            for (k = 0; k < kids.length; k++) {
                var p = path.concat([ci, kids[k]]);
                units.push({ path: p, key: p.join("/") });
            }
            return { units: units, name: String(g.name) };
        }
        if (kids.length !== 1) return null;
        path = path.concat([ci, kids[0]]);
        g = contents.property(kids[0]);
    }
    return null;
}

// params.each (default true): every selected group gets its own new layer.
// false: all selected groups of a layer go into ONE new layer together.
function zae_separateShape(params) {
    try {
        var doCenter = !!(params && params.center);
        var each = !(params && params.each === false);
        var comp = app.project ? app.project.activeItem : null;
        if (!(comp instanceof CompItem)) return _result(false, "Open a composition first.");

        var recs = _collectShapeUnits(comp), i, u, k;
        if (!recs.length) return _result(false, "No shape group selected. Select a group (e.g. \"Group 1\", \"Rectangle 1\") inside a shape layer — not the layer or \"Contents\".");

        // "Everything selected" is judged on the DRAWABLE top-level items only.
        // Counting operators too meant a layer with a root Trim Paths never
        // registered as fully selected, and was left holding just the Trim.
        for (i = 0; i < recs.length; i++) {
            var rec0 = recs[i];
            rec0.root = rec0.layer.property(_VROOT);
            rec0.drawTop = [];
            for (k = 1; k <= rec0.root.numProperties; k++) {
                if (_isDrawable(rec0.root.property(k))) rec0.drawTop.push(k);
            }
            var selTop = {}, selCount = 0;
            for (u = 0; u < rec0.units.length; u++) { if (rec0.units[u].path.length === 1) selTop[rec0.units[u].path[0]] = true; }
            for (k = 0; k < rec0.drawTop.length; k++) if (selTop[rec0.drawTop[k]]) selCount++;
            rec0.allTop = rec0.drawTop.length > 0 && selCount >= rec0.drawTop.length;
            // Per-group with everything selected: the source keeps the last unit,
            // so it never ends up empty (and layers parented to it stay).
            rec0.keepLast = each && rec0.allTop;
            if (rec0.allTop && (!each || rec0.units.length < 2)) {
                // One group selected and it holds the whole layer: split its
                // inner groups instead of refusing.
                var drilled = (each && rec0.units.length === 1) ? _drillUnits(rec0.root, rec0.units[0]) : null;
                if (drilled) {
                    rec0.units = drilled.units;
                    rec0.drilled = drilled.name;
                    rec0.keepLast = true;
                    continue;
                }
                return _result(false, "That selects everything in \"" + String(rec0.layer.name)
                    + "\" — nothing would be left behind. "
                    + (each ? "Select the groups INSIDE it, or deselect at least one group."
                            : "Turn on One layer each to split its groups apart, or deselect at least one group."));
            }
        }

        var created = [], moved = 0, centred = 0, centreTried = 0, mixed = [], drillNotes = [];
        app.beginUndoGroup("ZeusPack: Separate Shape");
        try {
            for (i = 0; i < recs.length; i++) {
                var rec = recs[i], shp = rec.layer, srcName = String(shp.name);
                // A locked layer still lets script edit its contents, but not
                // rename the copy ("Locked 2" instead of "Locked • B"). Unlock for
                // the operation; both layers are locked again afterwards.
                var wasLocked = false;
                try { wasLocked = !!shp.locked; if (wasLocked) shp.locked = false; } catch (eLk) {}

                var moving = rec.keepLast ? rec.units.slice(0, rec.units.length - 1) : rec.units;
                if (rec.drilled) {
                    var lastG = _propAtPath(rec.root, rec.units[rec.units.length - 1].path), lastName = "";
                    try { lastName = String(lastG.name); } catch (eLn) {}
                    drillNotes.push("\"" + rec.drilled + "\" held everything in \"" + srcName
                        + "\", so its " + rec.units.length + " groups were split; \"" + srcName
                        + "\" keeps \"" + lastName + "\"");
                }
                var movingKeys = {};
                for (u = 0; u < moving.length; u++) movingKeys[moving[u].key] = true;

                var batches = [];
                if (each) { for (u = 0; u < moving.length; u++) batches.push([moving[u]]); }
                else batches.push(moving);

                // Layers that go BELOW the source chain downwards from it, so two
                // of them keep their Contents order too.
                var belowAnchor = shp;
                for (var b = 0; b < batches.length; b++) {
                    var nm = srcName + " • sep";
                    if (each) {
                        var g = _propAtPath(rec.root, batches[b][0].path);
                        try { if (g) nm = srcName + " • " + String(g.name); } catch (eG) {}
                    }
                    // Duplicate first: the copy carries the identical layer
                    // transform, so the separated groups land exactly where they
                    // were. A duplicate lands directly above the source, so doing
                    // them in document order stacks the first group on top.
                    var nu = shp.duplicate();
                    try { nu.name = nm; } catch (eN) {}
                    _pruneTo(nu.property(_VROOT), "", _buildPlan(batches[b]));

                    // Keep the draw order: a group that was drawn UNDER everything
                    // that stays must not end up on top of it.
                    var place = _sepPlacement(rec.root, batches[b], movingKeys);
                    if (place === "below") {
                        try { nu.moveAfter(belowAnchor); belowAnchor = nu; } catch (eMv) {}
                    } else if (place === "mixed") {
                        mixed.push(String(nu.name));
                    }

                    if (doCenter) { centreTried++; if (_centerAnchorOnContent(nu, comp.time)) centred++; }
                    if (wasLocked) { try { nu.locked = true; } catch (eL2) {} }
                    created.push(String(nu.name));
                    moved += batches[b].length;
                }
                // Source: drop what moved — it now lives on the copies.
                _removeUnits(rec.root, moving);
                if (rec.keepLast && doCenter) {
                    centreTried++; if (_centerAnchorOnContent(shp, comp.time)) centred++;
                }
                if (wasLocked) { try { shp.locked = true; } catch (eL3) {} }
            }
        } finally {
            app.endUndoGroup();
        }

        var msg = "Separated " + moved + " group" + (moved === 1 ? "" : "s");
        msg += (created.length === 1) ? " into \"" + created[0] + "\"" : " into " + created.length + " layers";
        msg += " — position kept";
        if (doCenter) {
            // Say what actually happened: centring is refused when Scale or
            // Rotation is animated or driven by an expression.
            if (centred === centreTried) msg += ", anchor centred";
            else msg += ", anchor centred on " + centred + " of " + centreTried
                      + " (skipped where Scale/Rotation is animated or uses an expression)";
        }
        msg += ".";
        if (drillNotes.length) msg += " " + drillNotes.join("; ") + ".";
        if (mixed.length) {
            msg += " " + mixed.join(", ") + (mixed.length === 1 ? " was" : " were")
                 + " drawn between groups that stayed, so " + (mixed.length === 1 ? "it now draws" : "they now draw")
                 + " above them (a layer can't sit in the middle of another).";
        }
        return _result(true, msg, { created: created, groups: moved, centered: centred,
                                    centerTried: centreTried, each: each, mixed: mixed });
    } catch (e) {
        try { app.endUndoGroup(); } catch (e2) {}
        return _result(false, "Exception: " + e.toString());
    }
}

// ── Combine shape (inverse of Separate) ───────────────────────────────────────
// Bring shape groups from other layers into one target shape layer, keeping how
// they look. Two flows:
//   1. Two+ shape layers selected, no group selection -> merge every layer into
//      the bottom-most selected one (the others are deleted once emptied).
//   2. Group(s) selected in one layer plus a second shape layer selected -> move
//      just those groups into that second layer.
// AE has no cross-layer "copy property" API, so the internal Copy/Paste commands
// do the transfer. Paste lands the group in the target's own space, so its group
// Transform ▸ Position is nudged by the layers' offset to hold it in place —
// exact when the two layers share scale/rotation (differences are flagged).
function _xf(layer) {
    var tg = layer.property("ADBE Transform Group");
    return {
        pos: tg.property("ADBE Position").value,
        anc: tg.property("ADBE Anchor Point").value,
        scl: tg.property("ADBE Scale").value,
        rot: tg.property("ADBE Rotate Z").value
    };
}
function _approxEq(a, b) { return Math.abs(a - b) <= 0.01; }
function _sameScaleRot(x, y) {
    return _approxEq(x.scl[0], y.scl[0]) && _approxEq(x.scl[1], y.scl[1]) && _approxEq(x.rot, y.rot);
}
function _deselectAll(comp) {
    for (var i = 1; i <= comp.numLayers; i++) { try { comp.layer(i).selected = false; } catch (e) {} }
}
// Deep-clone a shape property tree from src into dst — the reliable cross-layer
// transfer AE gives no direct API for (and the clipboard route proved flaky). It
// walks the tree: indexed groups (Contents) get each child re-added by matchName;
// named groups (Transform) match the auto-created child and copy leaf values,
// keyframes and expressions.
function _isGroupProp(p) {
    try { return p.propertyType === PropertyType.INDEXED_GROUP || p.propertyType === PropertyType.NAMED_GROUP; }
    catch (e) { return false; }
}
function _childByMatch(grp, mn) {
    for (var i = 1; i <= grp.numProperties; i++) {
        try { if (String(grp.property(i).matchName) === mn) return grp.property(i); } catch (e) {}
    }
    return null;
}
// One leaf property, animation included. Goes through _copyPropAnimation so
// keyframes keep their temporal ease, interpolation (hold/linear/bezier),
// spatial tangents and roving — copying values alone turned every eased or
// hold key into a default linear one. A disabled expression is copied too, and
// stays disabled.
function _copyLeaf(sp, dp) {
    try { _copyPropAnimation(sp, dp); } catch (e) {}
    try {
        if (sp.expression) dp.expressionEnabled = !!sp.expressionEnabled;
    } catch (e2) {}
}
// The child of an indexed group to copy into.
//
// Most indexed groups start empty (a new group's Contents), so the child is
// simply added. A Stroke's Dashes group is different: it always holds every
// Dash/Gap/Offset slot, but the unused ones are HIDDEN — AE refuses any write
// to them ("the property or a parent property is hidden") until addProperty()
// switches them on. So the slot is always added first (that is what un-hides
// it); only for a leaf slot that already exists is the existing one used as a
// fallback. Group children never fall back: that could copy over a sibling.
function _slotOrAdd(dst, i, mn, isLeaf) {
    try { var a = dst.addProperty(mn); if (a) return a; } catch (e) {}
    if (!isLeaf) return null;
    try { if (i <= dst.numProperties && _mnOf(dst.property(i)) === mn) return dst.property(i); } catch (e2) {}
    try { return dst.property(mn); } catch (e3) { return null; }
}

// Is a pre-existing slot in use on the source? Hidden (unused) dash slots
// refuse even a no-op write; keyframed ones are in use by definition. Copying
// a hidden slot would switch it ON in the copy and change the dash pattern.
function _slotActive(p) {
    try { if (p.numKeys > 0) return true; } catch (e) {}
    try { p.setValue(p.value); return true; } catch (e2) { return false; }
}

// A leaf in a NAMED group that exists in the copy but is HIDDEN — the unused
// Dash/Gap/Offset slots of a Stroke's Dashes group (a named group, despite
// holding numbered slots). Writing to it throws, silently dropping the value,
// so Dash 14 came back as 10. If the source uses the slot, addProperty()
// switches it on in the copy; if the source doesn't, it is skipped (null) so
// the copy doesn't grow dashes the original never had.
function _unhideSlot(dst, dp, sp, mn) {
    if (!dp || _isGroupProp(sp) || _slotActive(dp)) return dp;
    if (!_slotActive(sp)) return null;
    try { dst.addProperty(mn); } catch (e) {}
    return _childByMatch(dst, mn);
}

function _copyGroupTree(src, dst) {
    var indexed = false;
    try { indexed = (src.propertyType === PropertyType.INDEXED_GROUP); } catch (e) {}
    for (var i = 1; i <= src.numProperties; i++) {
        var sp = null; try { sp = src.property(i); } catch (e1) {}
        if (!sp) continue;
        var dp = null, mn = "";
        try { mn = String(sp.matchName); } catch (e2) {}
        if (indexed) {
            var leaf = !_isGroupProp(sp);
            if (leaf && !_slotActive(sp)) continue;        // an unused dash slot
            dp = _slotOrAdd(dst, i, mn, leaf);
            if (dp && !leaf) { try { dp.name = sp.name; } catch (eN) {} }
        } else {
            dp = _childByMatch(dst, mn);
            if (!dp) { try { dp = dst.addProperty(mn); } catch (eA2) { dp = null; } }
            dp = _unhideSlot(dst, dp, sp, mn);
            if (!dp) continue;
        }
        if (!dp) continue;
        if (_isGroupProp(sp)) _copyGroupTree(sp, dp);
        else _copyLeaf(sp, dp);
    }
}
// Clone one shape group into dstRoot; returns the new group (or null).
function _cloneTopGroup(srcGroup, dstRoot) {
    var ng = null;
    try { ng = dstRoot.addProperty(String(srcGroup.matchName)); } catch (e) { return null; }
    try { ng.name = srcGroup.name; } catch (eN) {}
    _copyGroupTree(srcGroup, ng);
    return ng;
}
// Like _copyGroupTree, but only copies what `plan` keeps (see _planOf): used to
// rebuild a nested group's parent chain as a wrapper in another layer.
function _copyFiltered(src, dst, prefix, plan) {
    var indexed = _isIndexed(src);
    for (var i = 1; i <= src.numProperties; i++) {
        var sp = null; try { sp = src.property(i); } catch (e1) {}
        if (!sp) continue;
        var key = prefix + "/" + i;
        var what = _planOf(plan, key, sp, indexed);
        if (what === "drop") continue;
        var mn = _mnOf(sp), dp = null;
        if (indexed) {
            var leaf = !_isGroupProp(sp);
            if (leaf && !_slotActive(sp)) continue;        // an unused dash slot
            dp = _slotOrAdd(dst, i, mn, leaf);
            if (dp && !leaf) { try { dp.name = sp.name; } catch (eN) {} }
        } else {
            dp = _childByMatch(dst, mn);
            if (!dp) { try { dp = dst.addProperty(mn); } catch (eA2) { dp = null; } }
            dp = _unhideSlot(dst, dp, sp, mn);
            if (!dp) continue;
        }
        if (!dp) continue;
        if (what === "anc") _copyFiltered(sp, dp, key, plan);
        else if (_isGroupProp(sp)) _copyGroupTree(sp, dp);
        else _copyLeaf(sp, dp);
    }
}
// Is this group's Transform a pure translation — scale 100%, rotation 0°,
// skew 0, opacity 100%, nothing animated? Returns its offset (Position −
// Anchor) when it is, else null.
function _plainGroupOffset(grp) {
    try {
        var tg = grp.property("ADBE Vector Transform Group");
        for (var i = 1; i <= tg.numProperties; i++) {
            var p = tg.property(i);
            if (p.numKeys > 0) return null;
            if (p.expressionEnabled && p.expression) return null;
        }
        var s = tg.property("ADBE Vector Scale").value;
        if (!_approxEq(s[0], 100) || !_approxEq(s[1], 100)) return null;
        if (!_approxEq(tg.property("ADBE Vector Rotation").value, 0)) return null;
        var sk = tg.property("ADBE Vector Skew"); if (sk && !_approxEq(sk.value, 0)) return null;
        if (!_approxEq(tg.property("ADBE Vector Group Opacity").value, 100)) return null;
        var pos = tg.property("ADBE Vector Position").value, anc = tg.property("ADBE Vector Anchor").value;
        return [pos[0] - anc[0], pos[1] - anc[1]];
    } catch (e) { return null; }
}
// Can a nested unit be lifted out of its parent groups flat (no wrapper)?
// Only when every parent is a plain translation and holds no fill/stroke/
// operator that would style it. Returns the summed parent offset, or null.
function _flatOffset(srcRoot, path, plan) {
    var node = srcRoot, ox = 0, oy = 0, key = "";
    for (var d = 0; d < path.length - 1; d++) {
        try { node = node.property(path[d]); } catch (e) { return null; }
        if (!node) return null;
        key = key ? key + "/" + path[d] : String(path[d]);
        if (_mnOf(node) === _VGROUP) {
            var o = _plainGroupOffset(node);
            if (!o) return null;
            ox += o[0]; oy += o[1];
        } else if (_isIndexed(node)) {
            for (var k = 1; k <= node.numProperties; k++) {
                var c = null; try { c = node.property(k); } catch (eC) {}
                if (c && _planOf(plan, key + "/" + k, c, true) === "keep") return null;
            }
        }
    }
    return [ox, oy];
}

// ── Combine: placement maths ──────────────────────────────────────────────────
// A layer maps its own space to comp space by an affine map (2D: anchor,
// scale, rotation, position — through every parent). Sampled at three points
// rather than rebuilt from the properties, so parenting comes for free via
// _layerPointToComp.
function _layerAffine(layer, t) {
    var o = _layerPointToComp(layer, [0, 0], t);
    var x = _layerPointToComp(layer, [1, 0], t);
    var y = _layerPointToComp(layer, [0, 1], t);
    return { a: x[0] - o[0], b: x[1] - o[1], c: y[0] - o[0], d: y[1] - o[1], tx: o[0], ty: o[1] };
}
function _affApply(m, p) { return [m.a * p[0] + m.c * p[1] + m.tx, m.b * p[0] + m.d * p[1] + m.ty]; }
function _affInvApply(m, p) {
    var det = m.a * m.d - m.b * m.c;
    if (Math.abs(det) < 1e-12) return null;
    var x = p[0] - m.tx, y = p[1] - m.ty;
    return [(m.d * x - m.c * y) / det, (-m.b * x + m.a * y) / det];
}

// Source-layer space → container-layer space, as a group transform.
// { pure } when it is only a shift (the old fast path, no wrapper needed);
// otherwise position/scale/rotation for a wrapper group, and { shear } when no
// group transform can express it exactly (non-uniform scale meeting rotation).
function _spaceToSpace(src, dst, t) {
    var S = _layerAffine(src, t), C = _layerAffine(dst, t);
    var q0 = _affInvApply(C, _affApply(S, [0, 0]));
    var q1 = _affInvApply(C, _affApply(S, [1, 0]));
    var q2 = _affInvApply(C, _affApply(S, [0, 1]));
    if (!q0 || !q1 || !q2) return null;
    var u = [q1[0] - q0[0], q1[1] - q0[1]], v = [q2[0] - q0[0], q2[1] - q0[1]];
    var eps = 1e-6;
    var pure = Math.abs(u[0] - 1) < eps && Math.abs(u[1]) < eps && Math.abs(v[0]) < eps && Math.abs(v[1] - 1) < eps;
    var lu = Math.sqrt(u[0] * u[0] + u[1] * u[1]), lv = Math.sqrt(v[0] * v[0] + v[1] * v[1]);
    var rot = Math.atan2(u[1], u[0]) * 180 / Math.PI;
    var sy = (u[0] * v[1] - u[1] * v[0]) / (lu || 1);        // signed: keeps a flip
    var shear = (lu && lv) ? Math.abs((u[0] * v[0] + u[1] * v[1]) / (lu * lv)) > 1e-4 : false;
    return { pure: pure, pos: q0, scale: [lu * 100, sy * 100], rot: rot, shear: shear };
}

// Animated in a way that MOVES the layer: anchor, position, scale, rotation.
// Opacity is left out on purpose — it is carried (keys and all) onto the
// wrapper group, so an opacity fade does not make the placement approximate,
// and flagging it produced a misleading "placement matched at the current
// frame" note.
function _placementAnimated(layer) {
    var list = _transformProps(layer);
    for (var i = 0; i < list.length; i++) {
        if (list[i].name === "ADBE Opacity") continue;
        var p = list[i].prop;
        try { if (p.numKeys > 0) return true; } catch (e) {}
        try { if (p.expression && p.expressionEnabled) return true; } catch (e2) {}
    }
    return false;
}

// A layer or any of its parents is 3D, or has an animated transform — cases a
// single sampled placement cannot follow.
function _chainFlags(layer) {
    var f = { is3d: false, animated: false }, cur = layer, guard = 0;
    while (cur && guard++ < 32) {
        try { if (cur.threeDLayer) f.is3d = true; } catch (e) {}
        if (_placementAnimated(cur)) f.animated = true;
        var nx = null; try { nx = cur.parent; } catch (e2) {}
        cur = nx;
    }
    return f;
}

// Gradient fills/strokes in a shape tree. AE does not expose a gradient's
// colours to scripting at all (PropertyValueType.NO_VALUE: no read, no write),
// so a rebuilt copy would silently come back with the default gradient.
function _gradientNames(group, prefix, out) {
    var n = 0; try { n = group.numProperties; } catch (e) { return out; }
    for (var i = 1; i <= n; i++) {
        var p = null; try { p = group.property(i); } catch (e2) { continue; }
        if (!p) continue;
        var mn = _mnOf(p);
        if (mn === "ADBE Vector Graphic - G-Fill" || mn === "ADBE Vector Graphic - G-Stroke") {
            if (out.length < 4) out.push(prefix || "Contents");
            continue;
        }
        if (_isGroupProp(p)) {
            var nm = ""; try { nm = String(p.name); } catch (e3) {}
            _gradientNames(p, mn === _VGROUP ? (prefix ? prefix + " ▸ " + nm : nm) : prefix, out);
        }
    }
    return out;
}

// Does the layer have a layer style actually switched on? AE keeps an "ADBE
// Layer Styles" group on every layer (Blending Options plus each style, off),
// so a non-empty group means nothing — counting it flagged every layer.
function _hasLayerStyles(L) {
    var g = null;
    try { g = L.property("ADBE Layer Styles"); } catch (e) { return false; }
    if (!g) return false;
    var n = 0; try { n = g.numProperties; } catch (e2) { return false; }
    for (var i = 1; i <= n; i++) {
        var st = null; try { st = g.property(i); } catch (e3) { continue; }
        if (!st || _mnOf(st) === "ADBE Blend Options Group") continue;
        try { if (st.enabled) return true; } catch (e4) {}
    }
    return false;
}

// Groups in a shape tree that use a blend mode other than Normal. A group's
// blend mode composites onto everything beneath it in the WHOLE layer, and no
// wrapper isolates it — so moved into the container it starts blending with
// the container's own shapes (a Multiply that had nothing under it in its old
// layer suddenly darkens them). Script cannot reproduce the old result, so the
// caller says so.
function _blendGroups(grp, out) {
    var n = 0; try { n = grp.numProperties; } catch (e) { return out; }
    for (var i = 1; i <= n; i++) {
        var p = null; try { p = grp.property(i); } catch (e2) { continue; }
        if (!p || _mnOf(p) !== _VGROUP) continue;
        try {
            var bm = p.property("ADBE Vector Blend Mode");
            if (bm && Number(bm.value) !== 1 && out.length < 4) out.push(String(p.name));
        } catch (e3) {}
        _blendGroups(p.property("ADBE Vectors Group"), out);
    }
    return out;
}

// What on the source LAYER (not its contents) cannot travel into a group.
function _layerOnlyStuff(L) {
    var w = [];
    function has(mn) { try { var g = L.property(mn); return !!g && g.numProperties > 0; } catch (e) { return false; } }
    if (has("ADBE Effect Parade")) w.push("effects");
    if (has("ADBE Mask Parade")) w.push("masks");
    if (_hasLayerStyles(L)) w.push("layer styles");
    try { if (L.blendingMode !== BlendingMode.NORMAL) w.push("blend mode"); } catch (e1) {}
    return w;
}

function _opacityProp(L) {
    try { return L.property("ADBE Transform Group").property("ADBE Opacity"); } catch (e) { return null; }
}
function _opacityIsFull(L) {
    var p = _opacityProp(L);
    if (!p) return true;
    try { if (p.numKeys > 0 || (p.expressionEnabled && p.expression)) return false; } catch (e) {}
    try { return Math.abs(Number(p.value) - 100) < 1e-4; } catch (e2) { return true; }
}

// A transform wrapper group in `parentContents`, carrying the source layer's
// placement (and opacity) so its contents render exactly as they did.
function _makeWrapper(parentContents, name, map, srcLayer) {
    var w = parentContents.addProperty(_VGROUP);
    try { w.name = name; } catch (eN) {}
    var tg = w.property("ADBE Vector Transform Group");
    if (map) {
        try { tg.property("ADBE Vector Position").setValue(map.pos); } catch (e1) {}
        try { tg.property("ADBE Vector Scale").setValue(map.scale); } catch (e2) {}
        try { tg.property("ADBE Vector Rotation").setValue(map.rot); } catch (e3) {}
    }
    // Layer opacity (animation included) becomes the group's opacity.
    var op = _opacityProp(srcLayer);
    if (op && !_opacityIsFull(srcLayer)) {
        _copyPropAnimation(op, tg.property("ADBE Vector Group Opacity"));
    }
    return w;
}

// Root-level paint and operators (Fill, Stroke, Trim Paths, Repeater…) of a
// source layer that act on the groups being moved. An operator acts on every
// drawable item ABOVE it in the same group, so the ones that matter sit below
// the topmost moved unit. Without them a group whose colour lives at root —
// "Group 1" holding the shapes, "Fill 1" beside it — arrives invisible.
// Indices into the root, in order.
function _rootOpsFor(root, units) {
    var minTop = 1e9, out = [], i;
    for (i = 0; i < units.length; i++) if (units[i].path[0] < minTop) minTop = units[i].path[0];
    for (i = minTop + 1; i <= root.numProperties; i++) {
        if (!_isDrawable(root.property(i))) out.push(i);
    }
    return out;
}

// Can these root items move INSIDE each moved group and still render the same?
//   Fill   — always: it has no geometry of its own.
//   Stroke — only when the group it lands in is unscaled and unskewed; inside
//            a scaled group the stroke width would scale with it.
//   Trim Paths, Repeater, Merge Paths and other geometry operators — no: they
//            work in their group's coordinate space (pivot, offsets, path order),
//            which is not the root's, so those keep a wrapper.
function _opsInlineSafe(root, ops, units) {
    var hasStroke = false, i;
    for (i = 0; i < ops.length; i++) {
        var mn = _mnOf(root.property(ops[i]));
        if (mn === "ADBE Vector Graphic - Stroke") hasStroke = true;
        else if (mn !== "ADBE Vector Graphic - Fill") return false;
    }
    if (!hasStroke) return true;
    // Both the unit and the top-level group it may be copied inside of.
    for (i = 0; i < units.length; i++) {
        var chk = [units[i].path, [units[i].path[0]]];
        for (var c = 0; c < chk.length; c++) {
            var g = _propAtPath(root, chk[c]);
            try {
                var tg = g.property("ADBE Vector Transform Group");
                var sc = tg.property("ADBE Vector Scale"), sk = tg.property("ADBE Vector Skew");
                if (sc.numKeys > 0 || Math.abs(sc.value[0] - 100) > 1e-4 || Math.abs(sc.value[1] - 100) > 1e-4) return false;
                if (sk && (sk.numKeys > 0 || Math.abs(sk.value) > 1e-4)) return false;
            } catch (e) { return false; }
        }
    }
    return true;
}

function zae_combineShape(params) {
    try {
        var doCenter = !!(params && params.center);
        var comp = app.project ? app.project.activeItem : null;
        if (!(comp instanceof CompItem)) return _result(false, "Open a composition first.");
        var t = comp.time;

        var sel = comp.selectedLayers || [], shapes = [], i;
        for (i = 0; i < sel.length; i++) {
            var isShape = false;
            try { isShape = !!sel[i].property("ADBE Root Vectors Group"); } catch (eS) {}
            if (isShape) shapes.push(sel[i]);
        }
        if (!shapes.length) return _result(false, "Select shape content plus a container shape layer to combine.");

        // Selected shape units (groups, nested ones included), per owner layer.
        var recs = _collectShapeUnits(comp), byLayer = {}, j;
        for (j = 0; j < recs.length; j++) byLayer[recs[j].layer.index] = recs[j];
        var hasGroupSel = recs.length > 0;

        // Container = the selected shape layer that has NO selected groups.
        // Sources are {layer, units[]} (groups to move) or {layer, whole:true}.
        var container = null, sources = [];
        if (hasGroupSel) {
            var conts = [];
            for (i = 0; i < shapes.length; i++) { if (!byLayer[shapes[i].index]) conts.push(shapes[i]); }
            if (conts.length !== 1) {
                return _result(false, "Select the group(s) to move in one layer, then also select exactly ONE other shape layer as the container.");
            }
            container = conts[0];
            for (j = 0; j < recs.length; j++) {
                if (recs[j].layer.index === container.index) continue;
                sources.push({ layer: recs[j].layer, units: recs[j].units });
            }
        } else {
            // No group selection: merge whole layers into the bottom-most selected.
            if (shapes.length < 2) return _result(false, "Select shape content plus a container layer, or select two+ whole shape layers.");
            container = shapes[0];
            for (i = 1; i < shapes.length; i++) { if (shapes[i].index > container.index) container = shapes[i]; }
            for (i = 0; i < shapes.length; i++) {
                if (shapes[i].index === container.index) continue;
                sources.push({ layer: shapes[i], whole: true });
            }
        }
        if (!sources.length) return _result(false, "Nothing to combine — select groups in one layer plus a separate container layer.");
        // Top of the timeline first: the order their content stacks in.
        sources.sort(function (a, b) { return a.layer.index - b.layer.index; });

        // ── Refuse what cannot be copied, before touching anything ──
        var grads = [], s, m;
        for (s = 0; s < sources.length; s++) {
            var sroot0 = sources[s].layer.property(_VROOT), found = [];
            if (sources[s].whole) _gradientNames(sroot0, "", found);
            else {
                for (m = 0; m < sources[s].units.length; m++) {
                    var ug0 = _propAtPath(sroot0, sources[s].units[m].path), hit = [];
                    if (ug0) _gradientNames(ug0, "", hit);
                    if (hit.length) found.push(String(ug0.name));
                }
                // The root paint that travels with the groups (see _rootOpsFor).
                var ops0 = _rootOpsFor(sroot0, sources[s].units);
                for (m = 0; m < ops0.length; m++) {
                    var omn = _mnOf(sroot0.property(ops0[m]));
                    if (omn === "ADBE Vector Graphic - G-Fill" || omn === "ADBE Vector Graphic - G-Stroke") {
                        found.push(String(sroot0.property(ops0[m]).name) + " at root");
                    }
                }
            }
            if (found.length) grads.push("\"" + String(sources[s].layer.name) + "\" (" + found.join(", ") + ")");
        }
        if (grads.length) {
            return _result(false, "Can't combine " + grads.join("; ") + ": gradient fills/strokes "
                + "can't be copied by script — After Effects doesn't expose gradient colours, so they "
                + "would come back as the default gradient. Nothing was changed. Copy those groups by "
                + "hand (Ctrl+C on the group, Ctrl+V on the container's Contents).");
        }

        var dstRoot = container.property(_VROOT);
        var contFlags = _chainFlags(container);
        var warn = [], moved = 0, layersDeleted = 0, wrapped = 0, kept = 0;
        var contLocked = false;
        // Items created for sources ABOVE the container, by index, in creation
        // order: they move to the top of Contents afterwards so they keep
        // drawing over the container's own shapes.
        var toTop = [];
        // Record the newest item in the container's root (just appended) for the
        // move-to-top pass when its source layer sat above the container.
        var toTopRecord = function (isAbove) {
            if (isAbove) toTop.push(dstRoot.numProperties);
        };

        // Does the container have root-level operators (Trim, Repeater, Fill…)?
        // Those also act on anything inserted above them.
        // A plain Fill is left out: the moved shapes arrive with their own paint
        // drawn on top of it, so it doesn't change how they look. A Stroke, Trim
        // Paths, Repeater and the like visibly would.
        var contOps = [];
        for (i = 1; i <= dstRoot.numProperties; i++) {
            var cop = dstRoot.property(i);
            if (_isDrawable(cop) || _mnOf(cop) === "ADBE Vector Graphic - Fill") continue;
            contOps.push(String(cop.name));
        }
        var anyAbove = false;

        app.beginUndoGroup("ZeusPack: Combine Shape");
        try {
            try { contLocked = !!container.locked; if (contLocked) container.locked = false; } catch (eLk) {}

            for (s = 0; s < sources.length; s++) {
                var srcLayer = sources[s].layer, srcName = String(srcLayer.name);
                var srcRoot = srcLayer.property(_VROOT);
                var above = srcLayer.index < container.index;
                if (above) anyAbove = true;

                var map = _spaceToSpace(srcLayer, container, t);
                if (!map) { warn.push(srcName + ": could not work out its placement (zero scale?), skipped"); continue; }
                var flags = _chainFlags(srcLayer);
                if (flags.is3d || contFlags.is3d) warn.push(srcName + ": 3D layer, placement matched in 2D only");
                if (flags.animated || contFlags.animated) warn.push(srcName + ": animated layer transform, placement matched at the current frame");
                if (map.shear) warn.push(srcName + ": non-uniform scale with rotation can't be matched exactly");
                var lost = _layerOnlyStuff(srcLayer);
                if (lost.length) warn.push(srcName + ": its " + lost.join(", ") + " can't move into a group");

                // Group blend modes in what is moving (the whole layer, or just
                // the selected groups and their insides).
                var blends = [];
                if (sources[s].whole) _blendGroups(srcRoot, blends);
                else {
                    for (var bu = 0; bu < sources[s].units.length; bu++) {
                        var bug = _propAtPath(srcRoot, sources[s].units[bu].path);
                        if (!bug) continue;
                        try { var bmu = bug.property("ADBE Vector Blend Mode");
                              if (bmu && Number(bmu.value) !== 1) blends.push(String(bug.name)); } catch (eBm) {}
                        _blendGroups(bug.property("ADBE Vectors Group"), blends);
                    }
                }
                if (blends.length) {
                    warn.push(srcName + ": " + blends.join(", ") + (blends.length === 1 ? " uses" : " use")
                              + " a group blend mode, which inside the container blends with the container's "
                              + "shapes too, so it may look different");
                }

                var fullOpacity = _opacityIsFull(srcLayer);
                // A wrapper carries anything a plain shift can't: scale/rotation
                // differences and the layer's opacity.
                var needWrap = !map.pure || !fullOpacity;
                var createdHere = 0;

                if (sources[s].whole) {
                    // The whole layer becomes ONE group named after it. Its root
                    // operators (Trim Paths, Repeater, Fill…) stay scoped to its own
                    // shapes instead of leaking onto the container's.
                    var w = _makeWrapper(dstRoot, srcName, map, srcLayer);
                    var wc = w.property("ADBE Vectors Group");
                    var ok = [], failed = 0;
                    for (m = 1; m <= srcRoot.numProperties; m++) {
                        var gch = srcRoot.property(m);
                        var cl = null;
                        try { cl = _cloneTopGroup(gch, wc); } catch (eCl) { cl = null; }
                        // Count shapes only: the root Trim Paths or Stroke that
                        // travel along are not "groups" ("Combined 3 groups" for
                        // one group plus its Trim and Stroke).
                        if (cl) { ok.push(m); if (_isDrawable(gch)) moved++; } else failed++;
                    }
                    toTopRecord(above);
                    createdHere++;
                    // Only what was actually copied is removed. A failed copy keeps
                    // its original, and the layer with it.
                    for (m = ok.length - 1; m >= 0; m--) { try { srcRoot.property(ok[m]).remove(); } catch (eR) {} }
                    if (failed) {
                        kept += failed;
                        warn.push(srcName + ": " + failed + " item(s) could not be copied and were left on it");
                    } else {
                        try { if (srcLayer.locked) srcLayer.locked = false; } catch (eUl) {}
                        try { srcLayer.remove(); layersDeleted++; } catch (eD) {}
                    }
                    continue;
                }

                // ── Group mode ──
                var units = sources[s].units, plan = _buildPlan(units);
                // Root paint/operators acting on these groups travel with them, in
                // a wrapper so they keep acting on these groups only — never on
                // the container's own shapes.
                var rootOps = _rootOpsFor(srcRoot, units);
                // Prefer putting that paint INSIDE each moved group, so it arrives
                // as just "Group 2" rather than wrapped in a "Shape 2" group. Only
                // when that renders identically (see _opsInlineSafe) and nothing
                // else needs a wrapper; otherwise the wrapper carries them.
                var inlineOps = rootOps.length > 0 && !needWrap
                                && _opsInlineSafe(srcRoot, rootOps, units);
                if (rootOps.length && !inlineOps) needWrap = true;
                var injectOps = function (grp) {
                    if (!inlineOps || !grp) return;
                    var gc = null;
                    try { gc = grp.property("ADBE Vectors Group"); } catch (eGc) { return; }
                    for (var oi = 0; oi < rootOps.length; oi++) {
                        try { _cloneTopGroup(srcRoot.property(rootOps[oi]), gc); } catch (eIo) {}
                    }
                };
                var dst = dstRoot;
                if (needWrap) {
                    var ww = _makeWrapper(dstRoot, srcName, map, srcLayer);
                    dst = ww.property("ADBE Vectors Group");
                    toTopRecord(above);
                    createdHere++;
                }
                var done = [];               // units actually copied
                var tops = [], byTop = {};
                for (m = 0; m < units.length; m++) {
                    var tp = units[m].path[0];
                    if (!byTop[tp]) { byTop[tp] = []; tops.push(tp); }
                    byTop[tp].push(units[m]);
                }
                for (var ti = 0; ti < tops.length; ti++) {
                    var list = byTop[tops[ti]], offs = [], flat = true, q;
                    for (q = 0; q < list.length; q++) {
                        var o = (list[q].path.length === 1) ? [0, 0] : _flatOffset(srcRoot, list[q].path, plan);
                        if (!o) { flat = false; break; }
                        offs.push(o);
                    }
                    // Inside a wrapper the wrapper carries the placement; at the
                    // container's root a pure shift is applied to each group.
                    var shift = needWrap ? [0, 0] : map.pos;
                    if (flat) {
                        for (q = 0; q < list.length; q++) {
                            var ug = _propAtPath(srcRoot, list[q].path);
                            if (!ug) continue;
                            var nu = _cloneTopGroup(ug, dst);
                            if (!nu) continue;
                            _offsetPos(_groupPosProp(nu), shift[0] + offs[q][0], shift[1] + offs[q][1]);
                            injectOps(nu);
                            if (!needWrap) { toTopRecord(above); createdHere++; }
                            done.push(list[q]); moved++;
                        }
                    } else {
                        var tg = null; try { tg = srcRoot.property(tops[ti]); } catch (eT2) {}
                        if (!tg) continue;
                        var nw = null; try { nw = dst.addProperty(_mnOf(tg)); } catch (eW) {}
                        if (!nw) continue;
                        try { nw.name = tg.name; } catch (eWN) {}
                        _copyFiltered(tg, nw, String(tops[ti]), plan);
                        _offsetPos(_groupPosProp(nw), shift[0], shift[1]);
                        injectOps(nw);
                        if (!needWrap) { toTopRecord(above); createdHere++; }
                        for (q = 0; q < list.length; q++) done.push(list[q]);
                        moved += list.length; wrapped += list.length;
                    }
                }
                // After the groups, in their original order: an operator only acts
                // on what sits above it. The originals stay on the source, where
                // they still shape whatever is left there.
                if (!inlineOps) {
                    for (m = 0; m < rootOps.length; m++) {
                        try { _cloneTopGroup(srcRoot.property(rootOps[m]), dst); } catch (eOp) {}
                    }
                }
                if (done.length < units.length) {
                    kept += units.length - done.length;
                    warn.push(srcName + ": " + (units.length - done.length) + " group(s) could not be copied and were left on it");
                }
                // Remove only what was copied.
                _removeUnits(srcRoot, done);
                // "Empty" = nothing left that draws. A root Fill or Trim with no
                // shapes above it renders nothing, and keeping the layer for it
                // just leaves an invisible layer behind.
                var emptyNow = true;
                try {
                    for (m = 1; m <= srcRoot.numProperties; m++) {
                        if (_isDrawable(srcRoot.property(m))) { emptyNow = false; break; }
                    }
                } catch (eN2) { emptyNow = false; }
                if (emptyNow) {
                    try { if (srcLayer.locked) srcLayer.locked = false; } catch (eUl2) {}
                    try { srcLayer.remove(); layersDeleted++; } catch (eD2) {}
                }
            }

            // Stacking: content from layers ABOVE the container moves to the top
            // of its Contents (index 1 draws first/on top), in timeline order.
            // Done by index, last, because moveTo invalidates sibling references.
            // Everything else was appended at the bottom, which is already right
            // for layers that sat below the container.
            for (i = 0; i < toTop.length; i++) {
                try { dstRoot.property(toTop[i]).moveTo(i + 1); } catch (eMt) {}
            }

            // Optionally recentre the container's anchor on its (now larger) content.
            var centred = true;
            if (doCenter) centred = _centerAnchorOnContent(container, t);
            if (doCenter && !centred) warn.push("Center Anchor skipped (the container's Scale/Rotation is animated or uses an expression)");
            if (contLocked) { try { container.locked = true; } catch (eRl) {} }
            try { _deselectAll(comp); container.selected = true; } catch (eT) {}
        } finally {
            app.endUndoGroup();
        }

        if (anyAbove && contOps.length) {
            warn.push("the container's own " + contOps.join(", ") + " also act" + (contOps.length === 1 ? "s" : "")
                      + " on the shapes placed above them");
        }
        if (!_opacityIsFull(container)) warn.push("the container's opacity now also applies to the combined shapes");

        var msg = "Combined " + moved + " group" + (moved === 1 ? "" : "s")
                + (layersDeleted ? " (" + layersDeleted + " layer" + (layersDeleted === 1 ? "" : "s") + " emptied)" : "")
                + " into \"" + String(container.name) + "\""
                + (wrapped ? " (" + wrapped + " kept inside a copy of its parent group to hold its look)" : "")
                + " — position, stacking and keyframe easing kept.";
        if (warn.length) msg += " Note: " + warn.join("; ") + ".";
        return _result(true, msg, { container: String(container.name), groups: moved,
                                    kept: kept, warnings: warn });
    } catch (e) {
        try { app.endUndoGroup(); } catch (e2) {}
        return _result(false, "Exception: " + e.toString());
    }
}

// ── Text exploder ─────────────────────────────────────────────────────────────
// Split the selected text layer(s) into one text layer per character / word /
// line, each keeping its exact on-screen position. Each piece is a fresh text
// layer that carries only its own glyphs (clean for per-piece animation), styled
// from the source's TextDocument. Position is held by shifting the new layer's
// ANCHOR POINT in layer space by the measured offset of the piece within the
// original — so the source's Position, Scale and Rotation still apply unchanged.
// Widths come from sourceRectAtTime (real rendered metrics), no font math.

// Rendered width of a string in the measure layer's style. A trailing sentinel
// defeats sourceRectAtTime trimming trailing whitespace, so spaces between the
// text start and a piece are counted.
function _txtRect(prop, layer, t, str) {
    var d = prop.value; d.text = str; prop.setValue(d);
    return layer.sourceRectAtTime(t, false);
}
function _txtWidth(prop, layer, t, str) {
    if (str === "") return 0;
    // A trailing space is trimmed by sourceRectAtTime, so measure it with a
    // sentinel and subtract the sentinel back. Without a trailing space, measure
    // the string directly — injecting a sentinel glyph would add its own kerning
    // and skew the result.
    if (/\s$/.test(str)) {
        return _txtRect(prop, layer, t, str + "l").width - _txtRect(prop, layer, t, "l").width;
    }
    return _txtRect(prop, layer, t, str).width;
}
// Source Text lives under the Text group, not at the layer's top level, so
// layer.property("ADBE Text Document") is null — reach it through the group.
function _sourceTextProp(layer) {
    var g = layer.property("ADBE Text Properties");
    return g ? g.property("ADBE Text Document") : null;
}

function zae_explodeText(params) {
    try {
        params = params || {};
        var mode = String(params.mode || "char");   // "char" | "word" | "line"
        var doCenter = !!params.center;              // move each piece's anchor to its glyph centre
        var reverse = !!params.reverse;              // last piece on top instead of first

        var comp = app.project ? app.project.activeItem : null;
        if (!(comp instanceof CompItem)) return _result(false, "Open a composition first.");

        var lays = comp.selectedLayers || [], targets = [], i;
        for (i = 0; i < lays.length; i++) {
            if (String(lays[i].matchName) === "ADBE Text Layer") targets.push(lays[i]);
        }
        if (!targets.length) return _result(false, "Select a text layer first.");

        // Count pieces up front so a huge char explode can't run away.
        function piecesOf(text) {
            var out = [], m, re;
            if (mode === "line") {
                var lines = text.split(/\r\n|\r|\n/), off = 0, k;
                for (k = 0; k < lines.length; k++) {
                    var ls = lines[k];
                    if (/\S/.test(ls)) out.push({ a: off, s: ls.replace(/\s+$/, "") });
                    off += ls.length + 1;   // + the split char
                }
            } else if (mode === "word") {
                re = /\S+/g;
                while ((m = re.exec(text)) !== null) out.push({ a: m.index, s: m[0] });
            } else {                          // char
                for (var c = 0; c < text.length; c++) {
                    if (/\S/.test(text.charAt(c))) out.push({ a: c, s: text.charAt(c) });
                }
            }
            return out;
        }

        var total = 0, ti;
        for (ti = 0; ti < targets.length; ti++) {
            var tdoc = _sourceTextProp(targets[ti]).value;
            // Paragraph (box) text wraps on its own: those line breaks are not
            // "\n" in the string, and the box, not the baseline, is the origin.
            // The measuring below assumes point text, so a box layer would come
            // out with every soft-wrapped word piled onto the first line.
            var isBox = false;
            try { isBox = !!tdoc.boxText; } catch (eBx) {}
            if (isBox) {
                return _result(false, "\"" + String(targets[ti].name) + "\" is paragraph (box) text. "
                    + "Convert it to point text first (right-click the layer ▸ Convert to Point Text), then explode.");
            }
            total += piecesOf(tdoc.text).length;
        }
        if (!total) return _result(false, "Nothing to explode — the text layer is empty.");
        if (total > 500) return _result(false, "That would make " + total + " layers. Pick a coarser mode (Word/Lines) or a shorter layer (max 500).");

        var made = 0, animatedSrc = 0, centerSkipped = 0, parentedSrc = 0, textKeyed = 0;
        app.beginUndoGroup("ZeusPack: Explode Text (" + mode + ")");
        try {
            for (ti = 0; ti < targets.length; ti++) {
                var src = targets[ti];
                var srcTG = src.property("ADBE Transform Group");
                // A parented source holds its Position in the PARENT's space, so
                // the pieces must sit under the same parent to land in place.
                var srcPar = null;
                try { srcPar = src.parent; } catch (ePr) { srcPar = null; }
                if (srcPar) parentedSrc++;
                // An animated source transform is copied onto every piece instead
                // of snapshotting the current frame (which froze the animation).
                var srcAnimated = _transformAnimated(src);
                if (srcAnimated) animatedSrc++;
                var srcSep = false;
                try { srcSep = !!srcTG.property("ADBE Position").dimensionsSeparated; } catch (eSp) {}
                var srcAnchor = srcTG.property("ADBE Anchor Point").value;
                var srcPos   = srcTG.property("ADBE Position").value;
                var srcScale = srcTG.property("ADBE Scale").value;
                var srcRot   = srcTG.property("ADBE Rotate Z").value;
                var srcOpac  = srcTG.property("ADBE Opacity").value;

                var stProp = _sourceTextProp(src);
                try { if (stProp.numKeys > 0) textKeyed++; } catch (eTk) {}
                // AE stores text line breaks as CR (\r), sometimes CRLF. Normalise to
                // \n so the newline math below (lineIndex, lineStart, lineEnd) works —
                // otherwise every piece reads as line 0 and lands on the first line.
                var full = String(stProp.value.text).replace(/\r\n/g, "\n").replace(/\r/g, "\n");
                var just = stProp.value.justification;
                var t = comp.time;

                var pieces = piecesOf(full);
                if (!pieces.length) continue;
                var stackAnchor = src;   // where the next piece stacks (see moveBefore below)

                // One reusable measure layer, forced into the source's style so
                // its rendered widths match. addText() takes a string across all
                // AE builds; the TextDocument is applied afterwards via setValue.
                var measure = comp.layers.addText("Ag");
                var mProp = _sourceTextProp(measure);
                mProp.setValue(stProp.value);

                // Per-line vertical step: two-line block height minus one-line.
                var h1 = _txtRect(mProp, measure, t, "Ag").height;
                var h2 = _txtRect(mProp, measure, t, "Ag\nAg").height;
                var lineStep = (h2 - h1) || h1;

                for (var p = 0; p < pieces.length; p++) {
                    var a = pieces[p].a, s = pieces[p].s;
                    var before = full.substring(0, a);
                    var lineIndex = (before.match(/\n/g) || []).length;
                    var lineStart = before.lastIndexOf("\n") + 1;

                    // Pen-x at the piece start, measured THROUGH the piece then minus
                    // the piece width, so the kerning pair between the char before the
                    // piece and the piece's first glyph is included (measuring the bare
                    // prefix would drop that pair and drift the piece a fraction left).
                    var pw  = _txtWidth(mProp, measure, t, s);
                    var lwl = _txtWidth(mProp, measure, t, full.substring(lineStart, a) + s) - pw;
                    var lineEnd = full.indexOf("\n", a); if (lineEnd < 0) lineEnd = full.length;
                    var lw = _txtWidth(mProp, measure, t, full.substring(lineStart, lineEnd).replace(/\s+$/, ""));

                    var pieceLeft, newLeft;
                    if (just === ParagraphJustification.CENTER_JUSTIFY) { pieceLeft = -lw / 2 + lwl; newLeft = -pw / 2; }
                    else if (just === ParagraphJustification.RIGHT_JUSTIFY) { pieceLeft = -lw + lwl; newLeft = -pw; }
                    else { pieceLeft = lwl; newLeft = 0; }
                    var dx = pieceLeft - newLeft;
                    var dy = lineIndex * lineStep;

                    var nl = comp.layers.addText(s);       // string first (build-safe)
                    var doc = stProp.value; doc.text = s;  // then adopt source style
                    _sourceTextProp(nl).setValue(doc);
                    nl.threeDLayer = false;
                    // Start time FIRST: moving a layer's start slides its keyframes
                    // with it, so doing this after the animation copy below would
                    // offset every copied key by the source's start time.
                    try { nl.startTime = src.startTime; } catch (eSt) {}
                    // The piece layer is 2D, so feed 2-component transforms even when
                    // the source was 3D (a 3-comp value would throw on setValue).
                    var tg = nl.property("ADBE Transform Group");

                    // Placement anchor that keeps the piece where it was in the source.
                    var oldAx = srcAnchor[0] - dx, oldAy = srcAnchor[1] - dy;

                    if (srcAnimated) {
                        // The piece IS the source's transform with its anchor
                        // moved by a constant layer-space offset, so copying every
                        // transform channel (keys, easing, expressions) and then
                        // shifting the anchor keeps it exact at every frame.
                        // Centring the anchor would need a per-frame correction
                        // through the animated scale/rotation, so it is skipped.
                        var chans = ["ADBE Anchor Point", "ADBE Scale", "ADBE Rotate Z", "ADBE Opacity"];
                        for (var ch = 0; ch < chans.length; ch++) {
                            _copyPropAnimation(srcTG.property(chans[ch]), tg.property(chans[ch]), 2);
                        }
                        if (srcSep) {
                            try { tg.property("ADBE Position").dimensionsSeparated = true; } catch (eDs) {}
                            _copyPropAnimation(srcTG.property("ADBE Position_0"), tg.property("ADBE Position_0"));
                            _copyPropAnimation(srcTG.property("ADBE Position_1"), tg.property("ADBE Position_1"));
                        } else {
                            _copyPropAnimation(srcTG.property("ADBE Position"), tg.property("ADBE Position"), 2);
                        }
                        _shiftValue(tg.property("ADBE Anchor Point"), [-dx, -dy]);
                        if (doCenter) centerSkipped++;
                    } else if (doCenter) {
                        tg.property("ADBE Scale").setValue([srcScale[0], srcScale[1]]);
                        tg.property("ADBE Rotate Z").setValue(srcRot);
                        tg.property("ADBE Opacity").setValue(srcOpac);
                        // Recentre the anchor on the glyph box so scaling/rotating this
                        // piece pivots on its own centre. Moving the anchor shifts the
                        // render, so Position is compensated by the same offset — run
                        // through the layer's scale and rotation so it cancels exactly.
                        var r = nl.sourceRectAtTime(t, false);
                        var cx = r.left + r.width / 2, cy = r.top + r.height / 2;
                        var ddx = cx - oldAx, ddy = cy - oldAy;
                        var kx = srcScale[0] / 100, ky = srcScale[1] / 100;
                        var rad = srcRot * Math.PI / 180, cs = Math.cos(rad), sn = Math.sin(rad);
                        var ox = ddx * kx, oy = ddy * ky;
                        tg.property("ADBE Anchor Point").setValue([cx, cy]);
                        tg.property("ADBE Position").setValue([srcPos[0] + (ox * cs - oy * sn),
                                                               srcPos[1] + (ox * sn + oy * cs)]);
                    } else {
                        tg.property("ADBE Scale").setValue([srcScale[0], srcScale[1]]);
                        tg.property("ADBE Rotate Z").setValue(srcRot);
                        tg.property("ADBE Opacity").setValue(srcOpac);
                        tg.property("ADBE Anchor Point").setValue([oldAx, oldAy]);
                        tg.property("ADBE Position").setValue([srcPos[0], srcPos[1]]);
                    }
                    // Jump, not `parent =`: the values above are already in the
                    // parent's space, so compensation would undo them.
                    if (srcPar) { try { nl.setParentWithJump(srcPar); } catch (ePj) {} }
                    // Match the source's trim, not just its start. Out before in,
                    // so the two never cross mid-write.
                    try { nl.outPoint = src.outPoint; } catch (eOp) {}
                    try { nl.inPoint  = src.inPoint;  } catch (eIp) {}
                    try { nl.name = s.replace(/\s+/g, " "); } catch (eNm) {}
                    // Stacking. Normal: every piece goes just above the source, so
                    // the first piece ends on top. Reverse: each piece goes above the
                    // previous one, so the last piece ends on top (first just above src).
                    try { nl.moveBefore(reverse ? stackAnchor : src); } catch (eMv) {}
                    stackAnchor = nl;
                    made++;
                }

                measure.remove();
                try { src.enabled = false; } catch (eEn) {}   // hide the original; pieces replace it
            }
        } finally {
            app.endUndoGroup();
        }

        var note = "";
        if (parentedSrc) note += " Pieces keep the source's parent.";
        if (animatedSrc) note += " The source's transform animation was copied onto every piece.";
        if (centerSkipped) note += " Center Anchor was skipped for animated layers (it can't stay exact while scale/rotation animate).";
        if (textKeyed) note += " Source Text keyframes were not carried; pieces use the text at the current time.";
        return _result(true,
            "Exploded into " + made + " text layer" + (made === 1 ? "" : "s") + " by " + mode
            + ". The original layer was hidden — positions kept." + note,
            { mode: mode, layers: made, parented: parentedSrc, animated: animatedSrc,
              centerSkipped: centerSkipped });
    } catch (e) {
        try { app.endUndoGroup(); } catch (e2) {}
        return _result(false, "Exception: " + e.toString());
    }
}

// ═══════════════════════════════════════════════════════════════
//  SELF-UPDATE
// ═══════════════════════════════════════════════════════════════
// No releases and no tags: the version of record is ExtensionBundleVersion in
// the repo's own CSXS/manifest.xml. The panel reads that file raw from GitHub,
// compares it with what is installed, and this installs the difference.
//
// GitHub has no API for downloading one folder, so the whole repo archive is
// fetched and the zeuspack_ae_bridge/ folder is copied out of it.
//
// The Update button does NOT install. It unpacks that folder (install.bat +
// operator.ps1 + ae_bridge/) into the user's Downloads and opens it; the
// bundled install.bat is the single installer that copies into the CEP folder
// and sets PlayerDebugMode. One install path, no admin fight here, and no
// second destination to drift out of sync with the manual installer.
var _UPDATE_REPO    = "explainervid-glitch/zeusanimation-library";
var _UPDATE_BRANCH  = "main";
var _EXT_FOLDER     = "zeuspack_ae_bridge";
var _CEP_SYSTEM_DIR = "C:\\Program Files (x86)\\Common Files\\Adobe\\CEP\\extensions";
// Per-user CEP folder. The current user owns it, so writing here needs no admin
// rights and raises no UAC prompt — this is where the updater installs. AE loads
// extensions from here as well as from the system folder. Folder.userData is
// %APPDATA% (C:\Users\<user>\AppData\Roaming) on Windows, matching $env:APPDATA.
var _CEP_USER_DIR   = Folder.userData.fsName + "\\Adobe\\CEP\\extensions";

// PowerShell's -EncodedCommand takes base64 of UTF-16LE. Going through it
// sidesteps quoting entirely — the script travels as one opaque token, so paths
// with spaces, quotes or & need no escaping at either level
// (callSystem → powershell).
function _psEncode(script) {
    var bytes = "";
    for (var i = 0; i < script.length; i++) {
        var c = script.charCodeAt(i);
        bytes += String.fromCharCode(c & 0xff) + String.fromCharCode((c >> 8) & 0xff);
    }
    return _b64encode(bytes);
}

function _manifestVersionOf(file) {
    var txt = _readText(file);
    if (!txt) return "";
    var m = /ExtensionBundleVersion\s*=\s*"([^"]+)"/.exec(txt);
    return m ? String(m[1]) : "";
}

// What is actually on disk in the system CEP folder right now.
function zae_installedExtensionVersion(params) {
    try {
        var dir = (params && params.dir) ? String(params.dir) : _CEP_USER_DIR;
        var f = new File(dir + "/" + _EXT_FOLDER + "/CSXS/manifest.xml");
        if (!f.exists) {
            return _result(true, "not installed", { installed: false, version: "", path: f.fsName });
        }
        var v = _manifestVersionOf(f);
        return _result(true, v || "unknown", { installed: true, version: v, path: f.fsName });
    } catch (e) {
        return _result(false, "Exception: " + e.toString());
    }
}

function zae_downloadUpdate(params) {
    try {
        params = params || {};
        if (String($.os).indexOf("Windows") === -1) {
            return _result(false, "Automatic download is Windows-only. Download the repo from GitHub and run install.bat by hand.");
        }

        // Only the version is interpolated into a folder name, so strip anything
        // that is not safe for a path segment.
        var version = params.version
            ? String(params.version).replace(/[^0-9A-Za-z.\-]/g, "_")
            : "update";
        // "asset" = the URL is a release .zip, unpacked as-is into Downloads.
        // "source" = a source zipball, from which zeuspack_ae_bridge/ is pulled.
        // No URL at all falls back to the main-branch source archive.
        var mode = (params.mode === "source") ? "source" : (params.url ? "asset" : "source");
        var url  = params.url ? String(params.url)
                 : ("https://github.com/" + _UPDATE_REPO + "/archive/refs/heads/" + _UPDATE_BRANCH + ".zip");
        var urlLit = url.replace(/'/g, "''");        // PS single-quote escape
        var folder  = "ZeusPack-" + version;

        // The log path is baked in from Folder.temp (the exact path the host
        // reads back), NOT $env:TEMP inside PowerShell: a process AE spawns can
        // inherit a different TEMP, so the host would read an empty/absent log
        // and report a bare "Download failed" while the real error (or the
        // SAVED line) sat in a file it never looked at.
        var logPath = Folder.temp.fsName + "\\zeuspack_update.log";
        var logLit  = logPath.replace(/'/g, "''");   // PS single-quote escape

        // Downloads the release into the user's Downloads and opens it. It
        // installs nothing itself — install.bat inside the bundle is the one
        // installer. Non-elevated: the Downloads folder is the user's own, no UAC.
        //   asset  — the .zip is the bundle; unpack it straight into $dest.
        //   source — a source zipball; pull zeuspack_ae_bridge/ out of it.
        var script = ""
          + "$ErrorActionPreference='Stop';"
          + "$log = '" + logLit + "';"
          + "Set-Content -Path $log -Value ('ZeusPack download ' + (Get-Date));"
          + "try {"
          + "  [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12;"
          + "  $mode = '" + mode + "';"
          + "  $url  = '" + urlLit + "';"
          + "  $zip  = Join-Path $env:TEMP 'zeuspack_update.zip';"
          + "  $work = Join-Path $env:TEMP 'zeuspack_update_extract';"
          + "  Add-Content $log ('Downloading ' + $url);"
          + "  Invoke-WebRequest -Uri $url -OutFile $zip -UseBasicParsing;"
          // Resolve the real Downloads folder — it can be relocated off the
          // profile — from the shell-folder registry (GUID is Downloads),
          // falling back to %USERPROFILE%\Downloads.
          + "  $dl = (Get-ItemProperty 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\Shell Folders' -ErrorAction SilentlyContinue).'{374DE290-123F-4565-9164-39C4925E467B}';"
          + "  if (-not $dl) { $dl = Join-Path $env:USERPROFILE 'Downloads' }"
          + "  if (-not (Test-Path $dl)) { New-Item -ItemType Directory -Path $dl -Force | Out-Null }"
          + "  $dest = Join-Path $dl '" + folder + "';"
          + "  if (Test-Path $dest) { Remove-Item $dest -Recurse -Force }"
          + "  New-Item -ItemType Directory -Path $dest -Force | Out-Null;"
          + "  if ($mode -eq 'asset') {"
          + "    Expand-Archive -Path $zip -DestinationPath $dest -Force;"
          + "  } else {"
          + "    if (Test-Path $work) { Remove-Item $work -Recurse -Force }"
          + "    Expand-Archive -Path $zip -DestinationPath $work -Force;"
          + "    $root = Get-ChildItem $work -Directory | Select-Object -First 1;"
          + "    $from = Join-Path $root.FullName 'zeuspack_ae_bridge';"
          + "    if (-not (Test-Path $from)) { throw ('zeuspack_ae_bridge not found in the archive: ' + $from) }"
          + "    Copy-Item -Path (Join-Path $from '*') -Destination $dest -Recurse -Force;"
          + "    Remove-Item $work -Recurse -Force -ErrorAction SilentlyContinue;"
          + "  }"
          + "  Remove-Item $zip -Force -ErrorAction SilentlyContinue;"
          + "  Add-Content $log ('SAVED: ' + $dest);"
          + "  Start-Process explorer.exe $dest;"
          + "} catch {"
          + "  Add-Content $log ('ERROR: ' + $_.Exception.Message);"
          + "  exit 1;"
          + "}";

        var out = "";
        try {
            out = system.callSystem("powershell.exe -NoProfile -ExecutionPolicy Bypass -EncodedCommand "
                            + _psEncode(script));
        } catch (eRun) {
            return _result(false, "Could not start the download: " + eRun.toString());
        }

        // Believe the log the script wrote (its SAVED line carries the folder it
        // landed in). callSystem's own captured output is the fallback for when
        // the log itself could not be read.
        var logTxt = _readText(new File(logPath)) || "";
        var report = logTxt || (out ? String(out) : "");
        var saved  = /SAVED:\s*(.+)/.exec(report);
        if (/ERROR: /.test(report) || !saved) {
            return _result(false, "Download failed."
                         + (report ? " " + report.replace(/[\r\n]+/g, " ")
                                   : " (no output from PowerShell; check Preferences > Scripting & Expressions > Allow Scripts to Write Files and Access Network)"));
        }
        var dest = String(saved[1]).replace(/[\r\n]+$/, "");
        return _result(true, "Downloaded to " + dest
                     + ". Run install.bat in that folder to finish, then restart After Effects.",
                     { path: dest, version: version });
    } catch (e) {
        return _result(false, "Exception: " + e.toString());
    }
}

// ═══════════════════════════════════════════════════════════════
//  TEXT CONTROLS  (Control panel)
// ═══════════════════════════════════════════════════════════════
// A live view of the selected text layer's animator Range Selector(s) —
// Based On (characters/words/lines), Units, Offset, Start, End — that the
// panel can read and write. CEP cannot subscribe to AE, so the panel reads on
// demand (open / Refresh) and writes each edit through zae_setTextControl.
//
// matchNames used (documented, but wrapped in try/catch so a version that
// differs degrades to "not readable" rather than throwing):
//   Text group      ADBE Text Properties
//   Animators       ADBE Text Animators        (each: .name)
//   Selectors       ADBE Text Selectors        (first = the Range Selector)
//   Start/End/Offset ADBE Text Percent Start / End / Offset
//   Advanced group  ADBE Text Range Advanced
//     Based On      ADBE Text Range Type2   1=Characters 2=Chars(no spaces) 3=Words 4=Lines
//     Units         ADBE Text Range Units   1=Percentage 2=Index

function _activeComp() {
    var it = app.project ? app.project.activeItem : null;
    return (it instanceof CompItem) ? it : null;
}

// First selected layer that is a text layer, or null.
function _activeTextLayer() {
    var comp = _activeComp();
    if (!comp) return null;
    var sel = comp.selectedLayers || [];
    for (var i = 0; i < sel.length; i++) {
        try { if (sel[i].property("ADBE Text Properties")) return sel[i]; } catch (e) {}
    }
    return null;
}

// { value, keyed } for a property named mn under parent, or null if absent.
function _txGet(parent, mn) {
    try {
        var p = parent.property(mn);
        if (!p) return null;
        var keyed = false;
        try { keyed = p.numKeys > 0; } catch (e) {}
        return { value: p.value, keyed: keyed };
    } catch (e2) { return null; }
}

function zae_readTextControls(params) {
    try {
        var comp = _activeComp();
        if (!comp) return _result(true, "No active composition.", { isText: false });
        var sel = comp.selectedLayers || [];
        if (!sel.length) return _result(true, "Select a text layer.", { isText: false });

        var layer = _activeTextLayer();
        if (!layer) return _result(true, "The selected layer is not a text layer.", { isText: false });

        var tp = layer.property("ADBE Text Properties");
        var animGroup = null;
        try { animGroup = tp.property("ADBE Text Animators"); } catch (eA) { animGroup = null; }

        var animators = [];
        var nA = 0;
        if (animGroup) { try { nA = animGroup.numProperties; } catch (eN) { nA = 0; } }
        for (var k = 1; k <= nA; k++) {
            var an = animGroup.property(k);
            var sels = null, rng = null;
            try { sels = an.property("ADBE Text Selectors"); } catch (eS) {}
            if (sels) { try { rng = sels.property(1); } catch (eR) {} }

            var rec = { index: k, name: String(an.name || ("Animator " + k)),
                        hasRange: !!rng, selector: {}, props: [] };

            // Range Selector ▸ Advanced controls (Start/End/Offset are left off
            // on purpose — see _TX_ADV_MN for the matchNames).
            if (rng) {
                var adv = null;
                try { adv = rng.property("ADBE Text Range Advanced"); } catch (eAdv) {}
                if (adv) {
                    for (var ak in _TX_ADV_MN) {
                        if (!_TX_ADV_MN.hasOwnProperty(ak)) continue;
                        var got = _txGet(adv, _TX_ADV_MN[ak]);
                        if (got) rec.selector[ak] = got;
                    }
                }
            }

            // The animator's ADDED properties — whatever was put on it from the
            // "Animate" menu (Position, Scale, Opacity, Tracking, Fill Color…).
            // Read generically: 1-D values come back as a number, multi-D as an
            // array, so the panel can render the right number of inputs.
            var aprops = null;
            try { aprops = an.property("ADBE Text Animator Properties"); } catch (eP) {}
            if (aprops) {
                var nP = 0; try { nP = aprops.numProperties; } catch (eNP) { nP = 0; }
                for (var pi = 1; pi <= nP; pi++) {
                    var pr = aprops.property(pi);
                    var rp = { index: pi, name: String(pr.name || ("Property " + pi)) };
                    try {
                        var v = pr.value;
                        if (v !== null && typeof v === "object" && typeof v.length === "number") {
                            var arr = [];
                            for (var d = 0; d < v.length; d++) arr.push(v[d]);
                            rp.value = arr; rp.dims = arr.length;
                        } else {
                            rp.value = v; rp.dims = 1;
                        }
                    } catch (eVal) { rp.value = null; rp.dims = 0; }
                    try { rp.keyed = pr.numKeys > 0; } catch (eKk) { rp.keyed = false; }
                    rec.props.push(rp);
                }
            }
            animators.push(rec);
        }
        return _result(true, "ok", {
            isText: true, layer: String(layer.name || ""), animators: animators
        });
    } catch (e) {
        return _result(false, "Exception: " + e.toString());
    }
}

// Range Selector ▸ Advanced controls, by matchName. Start/End/Offset are
// deliberately excluded. These matchNames are documented but unverified on
// every AE version; anything missing is simply skipped (read) or reported (set)
// rather than throwing, so a rename degrades gracefully.
//   basedOn  1=Characters 2=Chars(no spaces) 3=Words 4=Lines
//   units    1=Percentage 2=Index
//   mode     1=Add 2=Subtract 3=Intersect 4=Min 5=Max 6=Difference
//   shape    1=Square 2=Ramp Up 3=Ramp Down 4=Triangle 5=Round 6=Smooth
//   amount / easeHigh / easeLow  numeric (%)
//   randomize  checkbox (0/1)
var _TX_ADV_MN = {
    basedOn:   "ADBE Text Range Type2",
    units:     "ADBE Text Range Units",
    mode:      "ADBE Text Selector Mode",
    amount:    "ADBE Text Selector Max Amount",
    shape:     "ADBE Text Range Shape",
    easeHigh:  "ADBE Text Range Ease High",
    easeLow:   "ADBE Text Range Ease Low",
    randomize: "ADBE Text Randomize Order"
};

function zae_setTextControl(params) {
    try {
        params = params || {};
        var idx    = Number(params.index) || 0;
        var target = String(params.target || "selector");
        if (!idx) return _result(false, "No animator specified.");

        var comp  = _activeComp();
        var layer = _activeTextLayer();
        if (!comp || !layer) return _result(false, "Select a text layer first.");

        var animator = layer.property("ADBE Text Properties")
                            .property("ADBE Text Animators").property(idx);

        var prop, label;
        if (target === "prop") {
            // An added animator property (Position, Scale, Opacity, …).
            var pIdx = Number(params.propIndex) || 0;
            if (!pIdx) return _result(false, "No property specified.");
            prop = animator.property("ADBE Text Animator Properties").property(pIdx);
            label = prop ? String(prop.name || "property") : "property";
        } else {
            // A Range Selector ▸ Advanced control.
            var key = String(params.key || "");
            var mn = _TX_ADV_MN[key];
            if (!mn) return _result(false, "Unknown control: " + key);
            var adv = animator.property("ADBE Text Selectors").property(1)
                             .property("ADBE Text Range Advanced");
            prop = adv.property(mn);
            label = key;
        }
        if (!prop) return _result(false, "That control is not on this animator.");

        // A number, or an array for a multi-dimensional property (Position, etc).
        var val = params.value;
        if (val === null || val === undefined) return _result(false, "No value to set.");

        app.beginUndoGroup("ZeusPack: text control");
        // A keyframed property rejects setValue; drop a key at the playhead so
        // the edit lands instead of throwing.
        var keyed = false;
        try { keyed = prop.numKeys > 0; } catch (eK) {}
        if (keyed) prop.setValueAtTime(comp.time, val);
        else       prop.setValue(val);
        app.endUndoGroup();

        return _result(true, "set " + label,
                     { index: idx, target: target, value: val, keyed: keyed });
    } catch (e) {
        try { app.endUndoGroup(); } catch (e2) {}
        return _result(false, "Exception: " + e.toString());
    }
}

// Trigger After Effects' own Undo. The keyboard shortcut goes to whichever app
// has focus, so a panel edit can't be undone with Ctrl+Z while the panel is
// focused — this runs AE's Undo directly. 16 is AE's stable menu-command id for
// Undo (17 is Redo); executeCommand ignores focus.
// ═══════════════════════════════════════════════════════════════
//  BOUND CONTROLS  (Control panel v2)
// ═══════════════════════════════════════════════════════════════
// A Text preset (.zfx) can bind a chosen set of properties. The Control panel
// shows ONLY those, reading/writing their live values on the active layer. The
// binding is a per-level {propertyIndex, matchName} chain from the layer down:
// the index resolves indexed groups (which animator), the matchName is the
// fallback when indices shift and how known enums are recognised.

function _propPath(prop) {
    var chain = [], p = prop, guard = 0;
    while (p && guard++ < 40) {
        var pi = 0;
        try { pi = p.propertyIndex; } catch (e) { pi = 0; }
        if (!pi) break;                     // reached the layer (no propertyIndex)
        var mn = "", nm = "";
        try { mn = String(p.matchName || ""); } catch (e2) {}
        try { nm = String(p.name || ""); } catch (e3) {}
        chain.unshift({ idx: pi, mn: mn, nm: nm });
        var par = null;
        try { par = p.parentProperty; } catch (e4) { par = null; }
        p = par;
    }
    return chain;
}

function _pathSig(chain) {
    var s = [];
    for (var i = 0; i < chain.length; i++) s.push(chain[i].idx);
    return s.join(".");
}

// The layer that owns a property — climb parentProperty until the object has no
// propertyIndex (that's the layer). Mirrors _propPath's climb so it agrees with
// how paths are built.
function _propLayer(prop) {
    var p = prop, guard = 0;
    while (p && guard++ < 40) {
        var pi = 0;
        try { pi = p.propertyIndex; } catch (e) { pi = 0; }
        if (!pi) return p;                    // no propertyIndex => the layer
        var par = null;
        try { par = p.parentProperty; } catch (e2) { par = null; }
        if (!par) return p;
        p = par;
    }
    return null;
}

// Same layer? Compare index within the (single) active comp — object identity is
// not reliable across ExtendScript wrappers.
function _sameLayer(a, b) {
    if (!a || !b) return false;
    var ia = -1, ib = -2;
    try { ia = a.index; } catch (e) {}
    try { ib = b.index; } catch (e2) {}
    return ia === ib;
}

function _resolvePath(layer, chain) {
    var p = layer;
    for (var i = 0; i < chain.length; i++) {
        var step = chain[i], next = null;
        try { next = p.property(step.idx); } catch (e) {}
        if ((!next || (step.mn && next.matchName !== step.mn)) && step.mn) {
            var byName = null;
            try { byName = p.property(step.mn); } catch (e2) {}
            if (byName) next = byName;      // index moved; non-indexed groups still resolve
        }
        if (!next) return null;
        p = next;
    }
    return p;
}

function _firstSelectedLayer() {
    var comp = _activeComp();
    if (!comp) return null;
    var sel = comp.selectedLayers || [];
    return sel.length ? sel[0] : null;
}

// Read a property's live value into a control record.
function _readPropValue(rec, prop) {
    try {
        var v = prop.value;
        if (v !== null && typeof v === "object" && typeof v.length === "number") {
            var arr = [];
            for (var d = 0; d < v.length; d++) arr.push(v[d]);
            rec.value = arr; rec.dims = arr.length;
        } else {
            rec.value = v; rec.dims = 1;
        }
    } catch (eV) { rec.missing = true; }
    try { rec.keyed = prop.numKeys > 0; } catch (eK) {}
    return rec;
}

// ── Layer stamp ──────────────────────────────────────────────────────────────
// Applying a preset (and grouping) drops a marker on the layer (the way Animation
// Composer marks applied layers) so the Control panel can show the right bound
// controls from the layer alone — no need to reselect the preset card.
//
// The marker COMMENT is just the plain name ("Fade Blur", "Group") — what reads
// cleanly on the timeline. Recognition does NOT ride on the comment: the marker's
// hidden parameters carry a `zeuspack` kind ("text" | "fx" | "group") and, for
// presets, the .zfx path. So a user's own marker that happens to share a preset's
// name is never mistaken for (or deleted as) ours.
//
// Older builds wrote prefixed comments ("ZeusPack | …", "ZeusPack FX+ | …",
// "ZeusPack Text ▸ …"); those are still recognised so existing projects keep
// working. If the host can't store marker parameters, the prefixed comment is
// written instead so recognition never silently breaks.
// Re-applying replaces the stamp rather than stacking markers.
var _TEXT_PREFIX = "ZeusPack | ";        // legacy Text-preset comment prefix
var _FX_PREFIX   = "ZeusPack FX+ | ";    // legacy FX+-preset comment prefix
var _TEXT_STAMP  = "ZeusPack Text ▸ ";   // older legacy prefix (path in comment)
var _TEXT_PARAM  = "zfxPath";            // marker-parameter key holding the path
var _KIND_PARAM  = "zeuspack";           // marker-parameter key holding the kind

// "W:\...\Down Fade.zfx" -> "Down Fade"
function _presetNameFromPath(zfxPath) {
    var s = String(zfxPath || "");
    var slash = Math.max(s.lastIndexOf("/"), s.lastIndexOf("\\"));
    if (slash >= 0) s = s.substring(slash + 1);
    if (s.length > 4 && s.substring(s.length - 4).toLowerCase() === ".zfx") s = s.substring(0, s.length - 4);
    return s;
}

// Read a marker's hidden parameters safely ({} when absent or unsupported).
function _markerParams(mv) {
    try { var p = mv.getParameters(); if (p) return p; } catch (e) {}
    return {};
}

// What kind of ZeusPack marker this is — "text" | "fx" | "group" — or "" when it
// isn't ours. Parameters first; legacy comment prefixes as the fallback.
function _zeusMarkerKind(mv) {
    if (!mv) return "";
    var p = _markerParams(mv);
    if (p[_KIND_PARAM]) return String(p[_KIND_PARAM]);
    var c = "";
    try { c = String(mv.comment || ""); } catch (eC) {}
    // FX+ first: its prefix is checked separately from the plain "ZeusPack | ".
    if (c.indexOf(_FX_PREFIX) === 0) return "fx";
    if (c.indexOf(_TEXT_PREFIX) === 0) return (p[_TEXT_PARAM] ? "text" : "group");
    if (c.indexOf(_TEXT_STAMP) === 0) return "text";
    return "";
}

// Shared marker writer: clear any existing ZeusPack stamp of the SAME layer, find
// a free time near the in-point (never clobbering a user's own marker), and drop
// a plain-named marker there with kind + .zfx path in its hidden parameters. One
// ZeusPack stamp per layer — re-applying replaces it rather than stacking.
// `legacyComment` is used only if the host refuses marker parameters.
function _stampLayerMarker(layer, comment, zfxPath, kind, legacyComment) {
    var mk = null;
    try { mk = layer.property("ADBE Marker"); } catch (e) { return false; }
    if (!mk) return false;
    try {
        for (var i = mk.numKeys; i >= 1; i--) {
            var old = null;
            try { old = mk.keyValue(i); } catch (eC) {}
            if (_zeusMarkerKind(old)) { try { mk.removeKey(i); } catch (eR) {} }
        }
    } catch (e2) {}
    try {
        var t = 0; try { t = layer.inPoint; } catch (eIn) {}
        var guard = 0;
        while (guard++ < 16) {
            var clash = false, n2 = 0;
            try { n2 = mk.numKeys; } catch (eN) { n2 = 0; }
            for (var j = 1; j <= n2; j++) {
                var kt = null; try { kt = mk.keyTime(j); } catch (eKt) {}
                if (kt !== null && Math.abs(kt - t) < 1e-4) { clash = true; break; }
            }
            if (!clash) break;
            t += 0.001;
        }
        var mv = new MarkerValue(String(comment));
        var pobj = {};
        pobj[_KIND_PARAM] = String(kind || "");
        if (zfxPath) pobj[_TEXT_PARAM] = String(zfxPath);
        var paramsOk = false;
        try { mv.setParameters(pobj); paramsOk = true; } catch (ePar) {}
        // No parameter support: fall back to the prefixed comment so the stamp is
        // still recognisable (re-apply replaces it; Control panel can read it).
        if (!paramsOk && legacyComment) mv = new MarkerValue(String(legacyComment));
        mk.setValueAtTime(t, mv);
        return true;
    } catch (e3) { return false; }
}

// Text preset: plain "<name>" — read back by the Control panel for auto-link.
function _stampTextLayer(layer, zfxPath) {
    var nm = _presetNameFromPath(zfxPath);
    return _stampLayerMarker(layer, nm, zfxPath, "text", _TEXT_STAMP + zfxPath);
}

// FX+ preset: plain "<name>" — a recognition flag only (no Control panel). Its
// `fx` kind keeps the Control panel from mistaking it for a Text stamp.
function _stampFxLayer(layer, zfxPath) {
    var nm = _presetNameFromPath(zfxPath);
    return _stampLayerMarker(layer, nm, zfxPath, "fx", _FX_PREFIX + nm);
}

// The FX+ flag on a layer, if any: the stored .zfx path, else the name from a
// legacy comment. "" when the layer carries no FX+ stamp.
function _fxStampOf(layer) {
    var mk = null;
    try { mk = layer.property("ADBE Marker"); } catch (e) { return ""; }
    if (!mk) return "";
    var n = 0; try { n = mk.numKeys; } catch (e2) { n = 0; }
    for (var i = 1; i <= n; i++) {
        var mv = null;
        try { mv = mk.keyValue(i); } catch (eC) { continue; }
        if (_zeusMarkerKind(mv) !== "fx") continue;
        var p = _markerParams(mv)[_TEXT_PARAM];
        if (p) return String(p);
        var c = ""; try { c = String(mv.comment || ""); } catch (eCm) {}
        return (c.indexOf(_FX_PREFIX) === 0) ? c.substring(_FX_PREFIX.length) : c;
    }
    return "";
}

// The Text-preset .zfx path a layer is stamped with, or "".
function _textStampOf(layer) {
    var mk = null;
    try { mk = layer.property("ADBE Marker"); } catch (e) { return ""; }
    if (!mk) return "";
    var n = 0; try { n = mk.numKeys; } catch (e2) { n = 0; }
    for (var i = 1; i <= n; i++) {
        var mv = null;
        try { mv = mk.keyValue(i); } catch (eC) { continue; }
        if (_zeusMarkerKind(mv) !== "text") continue;
        var p = _markerParams(mv)[_TEXT_PARAM];
        if (p) return String(p);
        // Oldest format: path written straight into the comment.
        var c = ""; try { c = String(mv.comment || ""); } catch (eCm) {}
        if (c.indexOf(_TEXT_STAMP) === 0) return c.substring(_TEXT_STAMP.length);
    }
    return "";
}

// The .zfx the Control panel/Bind should act on: the active layer's stamp wins
// (auto-link); the selected card is the fallback.
function _targetZfx(layer, cardPath) {
    var st = layer ? _textStampOf(layer) : "";
    return { path: st || String(cardPath || ""), source: st ? "layer" : (cardPath ? "card" : "none") };
}

// Save the properties currently selected in the timeline into a .zfx's binding
// list (append + dedupe by path signature).
function zae_bindProperties(params) {
    try {
        params = params || {};
        var comp = _activeComp();
        if (!comp) return _result(false, "Open a composition and select some properties.");

        // Collect the selected leaf properties (not groups). Use the comp-wide
        // selection so it works whether or not the layer bar itself is selected.
        var selP = [];
        try { selP = comp.selectedProperties || []; } catch (e) {}
        var allLeaves = [];
        for (var i = 0; i < selP.length; i++) {
            var pr = selP[i], isGroup = false;
            try {
                isGroup = (pr.propertyType === PropertyType.INDEXED_GROUP ||
                           pr.propertyType === PropertyType.NAMED_GROUP);
            } catch (e2) {}
            if (!isGroup) allLeaves.push(pr);
        }
        if (!allLeaves.length) {
            return _result(false, "Select one or more properties (not groups) in the timeline, then Bind.");
        }

        // Derive the target layer FROM the selected properties (the layer that
        // owns the first one), then keep only leaves on that same layer. This
        // fixes two leaks: a second selected layer bleeding its properties in,
        // and a bar-selected layer that differs from where the properties are.
        var layer = _propLayer(allLeaves[0]);
        if (!layer) return _result(false, "Could not resolve the layer for the selected properties.");
        var leaves = [];
        for (var q = 0; q < allLeaves.length; q++) {
            if (_sameLayer(_propLayer(allLeaves[q]), layer)) leaves.push(allLeaves[q]);
        }

        // Target the applied preset on that layer (its marker) if there is one;
        // otherwise the selected card passed from the panel.
        var tgt = _targetZfx(layer, params.path);
        var zfxPath = tgt.path;
        if (!zfxPath) return _result(false, "Apply a Text preset to this layer first, or select a Text card, then Bind.");
        var f = new File(zfxPath);
        if (!f.exists) return _result(false, "Preset not found: " + zfxPath);

        var doc = _parseJson(_readText(f) || "");
        if (!doc || doc.format !== _ZFX_FORMAT) {
            return _result(false, _baseName(f) + " is not a ZeusPack preset.");
        }
        var bound = doc.boundProps || [], have = {};
        for (var b = 0; b < bound.length; b++) have[bound[b].sig] = true;

        var added = 0;
        for (var k = 0; k < leaves.length; k++) {
            var chain = _propPath(leaves[k]);
            if (!chain.length) continue;
            var sig = _pathSig(chain);
            if (have[sig]) continue;
            var label = String(leaves[k].name || "Property");
            bound.push({ sig: sig, label: label, path: chain });
            have[sig] = true; added++;
        }
        doc.boundProps = bound;
        if (!_writeTextAtomic(f, JSON.stringify(doc))) return _result(false, "Could not write " + f.fsName);

        return _result(true, "Bound " + added + " propert" + (added === 1 ? "y" : "ies")
                     + " (" + bound.length + " total)", { count: bound.length, added: added });
    } catch (e) {
        return _result(false, "Exception: " + e.toString());
    }
}

// A cheap fingerprint of the current selection so the panel can poll for layer
// changes without doing the full (expensive) bound-controls read every tick.
// It changes when the active comp, the first selected layer, or that layer's
// applied-preset stamp changes — i.e. exactly when the Control panel should
// re-read. It deliberately ignores the playhead so scrubbing/playback is quiet.
function zae_selectionSig() {
    try {
        var comp = _activeComp();
        if (!comp) return _result(true, "ok", { sig: "no-comp" });
        var layer = _firstSelectedLayer();
        if (!layer) return _result(true, "ok", { sig: "comp:" + comp.id });
        var stamp = "";
        try { stamp = _textStampOf(layer); } catch (eS) {}
        var idx = 0; try { idx = layer.index; } catch (eI) {}
        var sig = "comp:" + comp.id + "|layer:" + idx + "|" + String(layer.name || "") + "|zfx:" + stamp;
        return _result(true, "ok", { sig: sig });
    } catch (e) {
        return _result(false, "Exception: " + e.toString());
    }
}

// The controls to show: each bound property resolved on the active layer.
function zae_readBoundControls(params) {
    try {
        params = params || {};
        var layer = _firstSelectedLayer();
        // The applied preset on the layer (its marker) wins; the selected card
        // is the fallback. So once a preset is applied, selecting the layer is
        // enough — no need to reselect its card.
        var tgt = _targetZfx(layer, params.path);
        var zfxPath = tgt.path;
        if (!zfxPath) {
            return _result(true, "No preset.", { controls: [], bound: 0, hasLayer: !!layer,
                                                 zfxPath: "", presetName: "", source: "none" });
        }
        var f = new File(zfxPath);
        if (!f.exists) {
            return _result(true, "The bound preset file is missing.",
                         { controls: [], bound: 0, hasLayer: !!layer,
                           zfxPath: "", presetName: "", source: tgt.source });
        }
        var doc = _parseJson(_readText(f) || "");
        if (!doc || doc.format !== _ZFX_FORMAT) return _result(false, _baseName(f) + " is not a ZeusPack preset.");
        var bound = doc.boundProps || [];
        var presetName = String(doc.name || _stripExt(_baseName(f)));

        var controls = [];
        for (var i = 0; i < bound.length; i++) {
            var bp = bound[i];
            var mn = (bp.path && bp.path.length) ? bp.path[bp.path.length - 1].mn : "";
            var rec = { sig: bp.sig, label: bp.label, mn: mn };
            if (layer) {
                var prop = _resolvePath(layer, bp.path || []);
                if (prop) _readPropValue(rec, prop);
                else rec.missing = true;
            } else {
                rec.missing = true;
            }
            controls.push(rec);
        }
        return _result(true, "ok", {
            controls: controls, bound: bound.length,
            hasLayer: !!layer, layer: layer ? String(layer.name || "") : "",
            zfxPath: zfxPath, presetName: presetName, source: tgt.source
        });
    } catch (e) {
        return _result(false, "Exception: " + e.toString());
    }
}

function zae_setBoundControl(params) {
    try {
        params = params || {};
        var zfxPath = String(params.path || ""), sig = String(params.sig || "");
        var val = params.value;
        if (!zfxPath || !sig) return _result(false, "Missing binding reference.");
        if (val === null || val === undefined) return _result(false, "No value to set.");
        var f = new File(zfxPath);
        if (!f.exists) return _result(false, "Preset not found.");
        var doc = _parseJson(_readText(f) || "");
        var bound = (doc && doc.boundProps) || [], bp = null;
        for (var i = 0; i < bound.length; i++) if (bound[i].sig === sig) { bp = bound[i]; break; }
        if (!bp) return _result(false, "That binding is no longer in the preset.");

        var comp = _activeComp(), layer = _firstSelectedLayer();
        if (!comp || !layer) return _result(false, "Select the layer first.");
        var prop = _resolvePath(layer, bp.path || []);
        if (!prop) return _result(false, "That property is not on this layer.");

        app.beginUndoGroup("ZeusPack: text control");
        var keyed = false;
        try { keyed = prop.numKeys > 0; } catch (eK) {}
        if (keyed) prop.setValueAtTime(comp.time, val);
        else       prop.setValue(val);
        app.endUndoGroup();

        // Report back what AE actually stored — it clamps (Opacity 0–100, etc.),
        // so the panel should show the clamped value, not the raw request.
        var actual = val, dims = 1;
        try {
            var rv = {}; _readPropValue(rv, prop);
            if (!rv.missing && rv.value !== undefined && rv.value !== null) {
                actual = rv.value; dims = rv.dims || 1;
            }
            if (rv.keyed !== undefined) keyed = rv.keyed;
        } catch (eRB) {}
        return _result(true, "set " + bp.label, { sig: sig, value: actual, dims: dims, keyed: keyed });
    } catch (e) {
        try { app.endUndoGroup(); } catch (e2) {}
        return _result(false, "Exception: " + e.toString());
    }
}

function zae_unbindProperty(params) {
    try {
        params = params || {};
        var zfxPath = String(params.path || ""), sig = String(params.sig || "");
        if (!zfxPath || !sig) return _result(false, "Missing binding reference.");
        var f = new File(zfxPath);
        if (!f.exists) return _result(false, "Preset not found.");
        var doc = _parseJson(_readText(f) || "");
        var bound = (doc && doc.boundProps) || [], out = [];
        for (var i = 0; i < bound.length; i++) if (bound[i].sig !== sig) out.push(bound[i]);
        doc.boundProps = out;
        if (!_writeTextAtomic(f, JSON.stringify(doc))) return _result(false, "Could not write preset.");
        return _result(true, "Unbound", { count: out.length });
    } catch (e) {
        return _result(false, "Exception: " + e.toString());
    }
}

function zae_undo(params) {
    try {
        app.executeCommand(16);
        return _result(true, "Undo");
    } catch (e) {
        return _result(false, "Could not undo: " + e.toString());
    }
}

function zae_redo(params) {
    try {
        app.executeCommand(17);
        return _result(true, "Redo");
    } catch (e) {
        return _result(false, "Could not redo: " + e.toString());
    }
}

function zae_unknown(action) {
    return _result(false, "Unknown action: " + String(action));
}
