'use strict';
// JSON-file session store: in-memory Map keyed by contact handle, persisted
// atomically (write temp + rename) so a restart resumes mid-interview.
// Single-process by design — enough for the free-tier contact cap; swap
// for a real database before scaling beyond one instance.

const fs = require('fs');
const path = require('path');

class SessionStore {
  constructor(dataDir) {
    this.dataDir = dataDir;
    this.file = path.join(dataDir, 'sessions.json');
    this.sessions = new Map();
    this.load();
  }

  load() {
    try {
      const parsed = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      for (const [handle, record] of Object.entries(parsed.sessions || {})) {
        this.sessions.set(handle, record);
      }
    } catch {
      // Missing/corrupt file: start empty rather than crash the webhook.
    }
  }

  get(handle) {
    return this.sessions.get(handle);
  }

  set(handle, record) {
    this.sessions.set(handle, record);
    this.save();
  }

  delete(handle) {
    this.sessions.delete(handle);
    this.save();
  }

  all() {
    return [...this.sessions.entries()].map(([handle, record]) => ({ handle, record }));
  }

  save() {
    fs.mkdirSync(this.dataDir, { recursive: true });
    const tmp = `${this.file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ sessions: Object.fromEntries(this.sessions) }, null, 2));
    fs.renameSync(tmp, this.file);
  }
}

module.exports = { SessionStore };
