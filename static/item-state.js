const fieldsFor = flag => flag === "read_later" ? ["read_later_at", "read_later_done_at"] : [`${flag}_at`];
const pruneInterval = 128;

// Batch read writes across articles without delaying their optimistic UI state.
// ItemStateQueue serializes other flag changes behind that item's save.
export class ReadBatchWriter {
  constructor(save) {
    this.save = save;
    this.pending = new Map();
    this.running = false;
    this.scheduled = false;
  }

  add(id, source = "unknown") {
    const done = new Promise((resolve, reject) => {
      if (!this.pending.has(source)) this.pending.set(source, new Map());
      const group = this.pending.get(source);
      if (!group.has(id)) group.set(id, []);
      group.get(id).push({ resolve, reject });
    });
    if (!this.running && !this.scheduled) {
      this.scheduled = true;
      queueMicrotask(() => this.flush());
    }
    return done;
  }

  async flush() {
    this.scheduled = false;
    this.running = true;
    while (this.pending.size) {
      const batch = this.pending;
      this.pending = new Map();
      for (const [source, group] of batch) {
        try {
          await this.save([...group.keys()], source);
          const result = { read_at: new Date().toISOString() };
          for (const waiters of group.values()) for (const waiter of waiters) waiter.resolve(result);
        } catch (error) {
          for (const waiters of group.values()) for (const waiter of waiters) waiter.reject(error);
        }
      }
    }
    this.running = false;
  }
}

// Keep clicks responsive while serializing writes to each article. A newer click
// remains visible even when an older request succeeds or fails out of date.
export class ItemStateQueue {
  constructor({ save, onChange, onSaved, onError, loadedUnreadIds = () => new Set() }) {
    Object.assign(this, { save, onChange, onSaved, onError, loadedUnreadIds });
    this.pending = new Map();
    this.changes = new Map();
    this.readers = new Set();
    this.version = 0;
    this.coveredVersion = 0;
    this.nextPruneSize = pruneInterval;
  }

  has(id, flag) { return this.pending.get(id)?.desired.has(flag) || false; }
  hasAny(flag) { return [...this.pending.values()].some(queue => queue.desired.has(flag)); }

  settle() {
    return Promise.all([...this.pending.values()].map(queue =>
      new Promise(resolve => queue.waiters.push({ resolve }))));
  }

  beginRead() {
    const version = this.version;
    const reader = {
      version,
      reconcile: (item, id = item.id) => this.reconcile(id, item, version),
      finish: () => {
        this.readers.delete(reader);
        this.prune(version, true);
      },
    };
    this.readers.add(reader);
    return reader;
  }

  prune(coveredVersion, readFinished = false) {
    this.coveredVersion = Math.max(this.coveredVersion, coveredVersion);
    if (this.changes.size < (readFinished ? pruneInterval : this.nextPruneSize)) return;
    let through = this.coveredVersion;
    for (const reader of this.readers) through = Math.min(through, reader.version);
    const unread = this.loadedUnreadIds();
    for (const [id, fields] of this.changes) {
      if (this.pending.has(id) || (fields.get("read_at")?.value && unread.has(id))) continue;
      if ([...fields.values()].every(change => change.version <= through)) this.changes.delete(id);
    }
    this.nextPruneSize = this.changes.size + pruneInterval;
  }

  // Responses that began before a click (or while its save was pending) must
  // not replace the user's newer state. Later reads can still sync other devices.
  reconcile(id, data, version) {
    for (const [field, change] of this.changes.get(id) || []) {
      if ((field === "read_at" && change.value) || change.version > version || (field.endsWith("_at") && this.has(id, change.flag))) data[field] = change.value;
    }
    return data;
  }

  publish(id, flag, patch) {
    const version = ++this.version;
    if (!this.changes.has(id)) this.changes.set(id, new Map());
    for (const [field, value] of Object.entries(patch))
      this.changes.get(id).set(field, { value, version, flag });
    this.onChange(id, patch);
  }

  set(item, flag, value, silent = false, complete = false, source) {
    // Browsing is one-way. Failed optimistic writes can still roll back in flush.
    if (flag === "read" && value !== true) return Promise.resolve(false);
    const id = item.id;
    let queue = this.pending.get(id);
    if (flag === "read" && item.read_at) {
      const intent = queue?.desired.get("read");
      return intent
        ? new Promise(resolve => queue.waiters.push({ resolve, flag, patch: intent.patch }))
        : Promise.resolve(true);
    }
    if (!queue) {
      queue = { desired: new Map(), confirmed: {}, running: false, waiters: [] };
      this.pending.set(id, queue);
    }
    if (!queue.desired.has(flag)) {
      for (const field of fieldsFor(flag)) queue.confirmed[field] = item[field] ?? null;
    }
    const timestamp = new Date().toISOString();
    if (["important", "read_later", "favorite"].includes(flag) && value && (!item.read_at || queue.desired.has("read"))) {
      // Each activation carries an unconfirmed acknowledgement. If an earlier
      // request fails, a later flag can still save both changes atomically.
      if (!queue.desired.has("read")) queue.confirmed.read_at = item.read_at ?? null;
      const readPatch = { read_at: item.read_at || timestamp };
      queue.desired.set("read", { value: true, silent: true, patch: readPatch });
      this.publish(id, "read", readPatch);
    }
    const patch = { [`${flag}_at`]: value ? timestamp : null };
    if (flag === "read_later") patch.read_later_done_at = !value && complete ? timestamp : null;
    queue.desired.set(flag, { value, silent, complete, patch, source });
    const done = new Promise(resolve => queue.waiters.push({ resolve, flag, patch }));
    this.publish(id, flag, patch);
    if (!queue.running) void this.flush(id, queue);
    return done;
  }

  async flush(id, queue) {
    queue.running = true;
    while (queue.desired.size) {
      const sent = new Map(queue.desired);
      let data, error;
      try {
        const body = Object.fromEntries([...sent].map(([flag, intent]) => [flag, intent.value]));
        if (sent.get("read_later")?.complete) body.read_later_done = true;
        data = await this.save(id, body, sent.get("read")?.source);
        data = data.state || data;
      } catch (failure) { error = failure; }
      const saved = {};
      for (const [flag, intent] of sent) {
        const fields = fieldsFor(flag);
        if (!error) {
          for (const field of fields)
            queue.confirmed[field] = Object.hasOwn(data, field) ? data[field] : intent.patch[field];
        }
        if (queue.desired.get(flag) !== intent) continue;
        queue.desired.delete(flag);
        const patch = Object.fromEntries(fields.map(field => [field, queue.confirmed[field]]));
        if (!error && flag === "read_later") {
          for (const field of ["detail_status", "ai_status", "detail_ready", "ai_conclusion_zh"])
            if (Object.hasOwn(data, field)) patch[field] = data[field];
        }
        this.publish(id, flag, patch);
        if (!error) saved[flag] = intent;
      }
      if (error) this.onError(error);
      else if (Object.keys(saved).length) this.onSaved(id, saved);
    }
    this.pending.delete(id);
    this.prune(this.version);
    for (const { resolve, flag, patch } of queue.waiters)
      resolve(!flag || fieldsFor(flag).every(field => !!queue.confirmed[field] === !!patch[field]));
  }
}
