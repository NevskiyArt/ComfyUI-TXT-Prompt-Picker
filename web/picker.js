import { app } from "../../scripts/app.js";
import { api } from "../../scripts/api.js";

app.registerExtension({
  name: "TxtPromptPicker.Browse",
  async beforeRegisterNodeDef(nodeType, nodeData) {
    if (nodeData.name !== "TxtPromptPicker") return;
    const previous = nodeType.prototype.onNodeCreated;
    nodeType.prototype.onNodeCreated = function () {
      const value = previous?.apply(this, arguments);
      const node = this;
      const fileWidget = this.widgets?.find(w => w.name === "filename");
      if (!fileWidget) return value;
      // Keep internal file ID in the saved workflow, show the source file name separately.
      const label = this.addWidget("text", "Loaded TXT", "No file selected", () => {}, { serialize: false });
      label.serialize = false;
      const seedWidget = this.widgets?.find(w => w.name === "seed");
      const splitWidget = this.widgets?.find(w => w.name === "split_mode");
      const legacyModes = {
        "Одна строка": "One line",
        "Пустая строка": "Blank line",
        "Разделитель ---": "Separator ---",
      };
      if (splitWidget) {
        splitWidget.options.values = ["One line", "Blank line", "Separator ---"];
        if (legacyModes[splitWidget.value]) splitWidget.value = legacyModes[splitWidget.value];
        const priorConfigure = this.onConfigure;
        this.onConfigure = function (...args) {
          const result = priorConfigure?.apply(this, args);
          const widget = this.widgets?.find(w => w.name === "split_mode");
          if (widget && legacyModes[widget.value]) widget.value = legacyModes[widget.value];
          return result;
        };
      }
      let uploading = false;
      let running = false;
      let stopping = false;
      let stopRequested = false;
      let queueInFlight = null;
      const button = this.addWidget("button", "📂 Choose TXT File...", "📂 Choose TXT File...", () => {
        if (uploading || running || stopping) return;
        const picker = document.createElement("input");
        picker.type = "file";
        picker.accept = ".txt,text/plain";
        picker.style.display = "none";
        document.body.appendChild(picker);
        picker.addEventListener("cancel", () => picker.remove(), { once: true });
        picker.addEventListener("change", async () => {
          const file = picker.files?.[0];
          picker.remove();
          if (!file || uploading || running || stopping) return;
          if (file.size > 10 * 1024 * 1024) {
            window.alert("TXT exceeds 10 MiB. Please select a smaller file.");
            return;
          }
          try {
            uploading = true;
            button.value = "Uploading...";
            node.setDirtyCanvas(true, true);
            const data = new FormData();
            data.append("file", file, file.name);
            const response = await api.fetchApi("/txt_prompt_picker/upload", { method: "POST", body: data });
            const result = await response.json();
            if (!response.ok) throw new Error(result.error || "Upload failed");
            fileWidget.value = result.filename;
            label.value = `${result.original} (${result.line_count ?? "?"} lines)`;
            node.setDirtyCanvas(true, true);
          } catch (error) {
            window.alert(`Could not load TXT: ${error.message}`);
          } finally {
            uploading = false;
            button.value = "📂 Choose TXT File...";
            node.setDirtyCanvas(true, true);
          }
        }, { once: true });
        picker.click();
      }, { serialize: false });
      // Range controls are saved in the workflow, but are not Python node inputs.
      // 0 is an optional shortcut for the first (Start) or last (End) prompt.
      const rangeMode = this.addWidget("combo", "Generation mode", "All prompts", () => {}, {
        values: ["All prompts", "Selected range"], serialize: false,
      });
      const rangeStart = this.addWidget("number", "Start prompt", 1, () => {}, {
        min: 0, max: 10000000, step: 1, precision: 0, serialize: false,
      });
      const rangeEnd = this.addWidget("number", "End prompt (0 = last)", 0, () => {}, {
        min: 0, max: 10000000, step: 1, precision: 0, serialize: false,
      });
      const status = this.addWidget("text", "Queue status", "Ready", () => {}, { serialize: false });
      status.serialize = false;
      this.addWidget("button", "▶ Generate Prompts", "▶ Generate Prompts", async () => {
        if (running || stopping) return;
        if (uploading) {
          window.alert("Wait until the TXT file has finished loading.");
          return;
        }
        if (!fileWidget.value || (fileWidget.value === "(choose TXT)" || fileWidget.value === "(выбери TXT)")) {
          window.alert("Choose a TXT file first.");
          return;
        }
        // Snapshot the settings before the first await. Changing the mode while
        // queuing must not change the active range or seed restoration.
        const filename = fileWidget.value;
        const splitMode = splitWidget.value;
        const selected = rangeMode.value === "Selected range";
        const requestedFirst = Number(rangeStart.value);
        const requestedLast = Number(rangeEnd.value);
        const originalSeed = Number(seedWidget.value) || 0;
        let submitted = 0;
        try {
          running = true;
          stopRequested = false;
          if (node.inputs?.some(input => ["filename", "split_mode", "seed"].includes(input.name) && input.link != null)) {
            throw new Error("Disconnect external filename, split_mode or seed inputs before starting a TXT series.");
          }
          status.value = "Checking TXT...";
          node.setDirtyCanvas(true, true);
          const params = new URLSearchParams({filename, split_mode: splitMode});
          const infoResponse = await api.fetchApi(`/txt_prompt_picker/info?${params.toString()}`);
          const info = await infoResponse.json();
          if (stopRequested) return;
          if (!infoResponse.ok) throw new Error(info.error || "Could not read TXT file");
          const total = info.count;
          if (!Number.isSafeInteger(total) || total < 1) throw new Error("No prompts in TXT");
          // Selected range is absolute and inclusive. Start=0 means first;
          // End=0 means last. All prompts retains the legacy seed-offset behavior.
          const first = selected ? (requestedFirst === 0 ? 1 : requestedFirst) : 1;
          const last = selected ? (requestedLast === 0 ? total : requestedLast) : total;
          if (!Number.isSafeInteger(first) || !Number.isSafeInteger(last) ||
              first < 1 || last < first || last > total) {
            throw new Error(`Invalid range ${requestedFirst}–${requestedLast}. TXT contains ${total} prompts. Start: 0 or 1–${total}; End: 0 (last) or Start–${total}.`);
          }
          const count = last - first + 1;
          const start = selected ? first - 1 : originalSeed;
          for (let i = 0; i < count; i++) {
            if (stopRequested) break;
            if (fileWidget.value !== filename || splitWidget.value !== splitMode) {
              throw new Error("TXT file or split mode changed during queueing. Start a new series after the queued jobs finish or stop them first.");
            }
            seedWidget.value = start + i;
            status.value = `Queuing ${i + 1}/${count} (prompt ${selected ? first + i : (start + i) % total + 1}/${total})`;
            node.setDirtyCanvas(true, true);
            let accepted;
            try {
              queueInFlight = Promise.resolve(app.queuePrompt(0, 1));
              accepted = await queueInFlight;
            } finally {
              queueInFlight = null;
            }
            if (stopRequested) break;
            // New ComfyUI versions return false for a rejected submission.
            // Some older versions return undefined on success.
            if (accepted === false) throw new Error("ComfyUI rejected a queued job. Check the workflow and the ComfyUI error message.");
            submitted++;
          }
          if (!stopRequested) {
            seedWidget.value = selected ? originalSeed : start + count;
            status.value = `Queued ${submitted} jobs. ComfyUI will process them in order.`;
          }
        } catch (err) {
          if (!stopRequested) {
            status.value = `Error after ${submitted} queued: ${err.message}`;
            window.alert(`TXT Prompt Picker: ${err.message}`);
          }
        } finally {
          // Restore the original cursor even if the mode was changed mid-run.
          if (selected) seedWidget.value = originalSeed;
          running = false;
          node.setDirtyCanvas(true, true);
        }
      }, { serialize: false });
      this.addWidget("button", "⏹ Stop Entire Series", "⏹ Stop Entire Series", async () => {
        if (stopping) return;
        stopping = true;
        stopRequested = true;
        // No further submissions can begin. If one is already in flight,
        // repeat both operations after it settles to catch a late arrival.
        const pending = queueInFlight;
        status.value = "Stopping entire series...";
        node.setDirtyCanvas(true, true);
        const errors = [];
        const stopServer = async () => {
          try {
            // ComfyUI queue is global. Clear it before interrupting the active job
            // so that the next queued prompt cannot start in between.
            const response = await api.fetchApi("/queue", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ clear: true })
            });
            if (!response.ok) errors.push("clear queue failed");
          } catch (err) {
            errors.push(`clear queue failed: ${err.message}`);
          }
          try {
            const response = await api.fetchApi("/interrupt", { method: "POST" });
            if (!response.ok) errors.push("interrupt failed");
          } catch (err) {
            errors.push(`interrupt failed: ${err.message}`);
          }
        };
        try {
          await stopServer();
          if (pending) {
            try { await pending; } catch (_) { /* rejected jobs also need cleanup */ }
            await stopServer();
          }
          status.value = errors.length
            ? `Stop requested with errors: ${errors.join("; ")}`
            : "Stopped. Pending queue cleared; current generation interrupt requested.";
          if (errors.length) window.alert(`TXT Prompt Picker: ${errors.join("; ")}`);
        } finally {
          stopping = false;
          node.setDirtyCanvas(true, true);
        }
      }, { serialize: false });
      // Put the pick button near the filename field, which is an internal upload ID.
      const arr = this.widgets;
      const pos = arr.indexOf(fileWidget);
      const bpos = arr.indexOf(button);
      if (pos >= 0 && bpos >= 0) {
        arr.splice(bpos, 1);
        arr.splice(pos, 0, button);
      }
      return value;
    };
  }
});
