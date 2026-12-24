'use strict';

/**
 * Reads what Claude Code subagents are doing from the transcripts Claude Code
 * writes to <config>/projects/<project>/<session>/subagents/agent-<id>.jsonl.
 *
 * Only tool names and short, low-risk hints (a file name, a Bash description)
 * leave this module. Prompts, commands, tool output and replies never do.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { DEFAULT_TRANSCRIPT_TAIL_BYTES, readFileTail } = require('./file-tail');

const MINUTE_MS = 60 * 1000;
const RECENT_WINDOW_MS = 24 * 60 * MINUTE_MS;
// A running tool writes nothing until it returns, so it gets longer to be silent.
const QUIET_AFTER_MS = 2 * MINUTE_MS;
const QUIET_AFTER_TOOL_MS = 10 * MINUTE_MS;
const HEAD_BYTES = 64 * 1024;
const MAX_AGENTS = 60;
const MAX_STEPS = 4;
const MAX_TEXT = 100;
const FILE_KEYS = ['file_path', 'notebook_path', 'path'];

function getTranscriptsDir(env = process.env) {
  return path.join(env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'), 'projects');
}

function shorten(value) {
  const text = typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '';
  return text.length > MAX_TEXT ? `${text.slice(0, MAX_TEXT - 1)}…` : text;
}

function baseName(value) {
  return typeof value === 'string' ? value.split(/[\\/]/).filter(Boolean).pop() || '' : '';
}

function describeStep(block) {
  const input = block.input && typeof block.input === 'object' ? block.input : {};
  const fileKey = FILE_KEYS.find(key => typeof input[key] === 'string');
  return {
    tool: shorten(String(block.name || 'Tool')),
    hint: shorten(fileKey ? baseName(input[fileKey]) : input.description),
  };
}

function listDirs(dir) {
  try {
    return fs.readdirSync(dir, { withFileTypes: true })
      .filter(entry => entry.isDirectory())
      .map(entry => path.join(dir, entry.name));
  } catch {
    return [];
  }
}

function findTranscripts(root, now) {
  const found = [];
  for (const sessionDir of listDirs(root).flatMap(listDirs)) {
    const dir = path.join(sessionDir, 'subagents');
    let names;
    try {
      names = fs.readdirSync(dir);
    } catch {
      continue;
    }
    for (const name of names) {
      const match = /^agent-([\w-]+)\.jsonl$/.exec(name);
      if (!match) continue;
      const file = path.join(dir, name);
      try {
        const { mtimeMs } = fs.lstatSync(file);
        if (now - mtimeMs <= RECENT_WINDOW_MS) {
          found.push({ file, id: match[1], sessionId: path.basename(sessionDir), mtimeMs });
        }
      } catch {
        // The transcript was removed between the listing and the stat.
      }
    }
  }
  return found.sort((a, b) => b.mtimeMs - a.mtimeMs).slice(0, MAX_AGENTS);
}

function readMeta(file) {
  try {
    const meta = JSON.parse(fs.readFileSync(file.replace(/\.jsonl$/, '.meta.json'), 'utf8'));
    return meta && typeof meta === 'object' ? meta : {};
  } catch {
    return {};
  }
}

function readStartedAt(file) {
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    const buffer = Buffer.alloc(HEAD_BYTES);
    const text = buffer.toString('utf8', 0, fs.readSync(fd, buffer, 0, HEAD_BYTES, 0));
    const match = /"timestamp":"([^"]+)"/.exec(text);
    return match ? Date.parse(match[1]) || null : null;
  } catch {
    return null;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

function parseRows(text) {
  const rows = [];
  for (const line of text.split('\n')) {
    if (!line) continue;
    try {
      const row = JSON.parse(line);
      if (row && typeof row === 'object') rows.push(row);
    } catch {
      // The first line of a tail, or a line still being written, can be partial.
    }
  }
  return rows;
}

function summarizeRows(rows) {
  const steps = [];
  const pending = new Set();
  const summary = { steps, ended: false, toolRunning: false, cwd: '', model: '', type: '' };
  for (const row of rows) {
    if (row.cwd) summary.cwd = row.cwd;
    if (row.attributionAgent) summary.type = row.attributionAgent;
    const message = row.message;
    if (!message || (row.type !== 'assistant' && row.type !== 'user')) continue;
    const blocks = Array.isArray(message.content) ? message.content.filter(Boolean) : [];
    if (row.type === 'user') {
      summary.ended = false;
      for (const block of blocks) if (block.type === 'tool_result') pending.delete(block.tool_use_id);
      continue;
    }
    if (message.model) summary.model = message.model;
    summary.ended = message.stop_reason === 'end_turn';
    for (const block of blocks) {
      if (block.type !== 'tool_use') continue;
      pending.add(block.id);
      steps.push(describeStep(block));
    }
  }
  summary.toolRunning = pending.size > 0;
  summary.steps = steps.slice(-MAX_STEPS).reverse();
  return summary;
}

function readAgent(entry, now) {
  const tail = readFileTail(entry.file, DEFAULT_TRANSCRIPT_TAIL_BYTES);
  if (!tail) return null;
  const meta = readMeta(entry.file);
  const summary = summarizeRows(parseRows(tail.text));
  const quietAfter = summary.toolRunning ? QUIET_AFTER_TOOL_MS : QUIET_AFTER_MS;
  let state = 'working';
  if (meta.finished === true || summary.ended) state = 'done';
  else if (now - entry.mtimeMs > quietAfter) state = 'quiet';
  return {
    id: entry.id,
    sessionId: entry.sessionId,
    project: shorten(baseName(summary.cwd)),
    type: shorten(meta.agentType || summary.type) || 'agent',
    task: shorten(meta.description),
    model: shorten(meta.model || summary.model),
    state,
    toolRunning: state === 'working' && summary.toolRunning,
    steps: summary.steps,
    startedAt: readStartedAt(entry.file),
    lastActivityAt: Math.round(entry.mtimeMs),
  };
}

/** Subagents active in the last 24 hours, most recently active first. */
function loadAgentActivity({ root = getTranscriptsDir(), now = Date.now() } = {}) {
  return findTranscripts(root, now).map(entry => readAgent(entry, now)).filter(Boolean);
}

module.exports = { getTranscriptsDir, loadAgentActivity };
