/**
 * Tests for scripts/lib/agent-activity.js
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { getTranscriptsDir, loadAgentActivity } = require('../../scripts/lib/agent-activity');

let passed = 0;
let failed = 0;
const NOW = Date.parse('2026-01-02T12:00:00.000Z');
const MINUTE = 60 * 1000;

function test(name, fn) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ecc-agent-activity-'));
  try {
    fn(root);
    console.log(`  ✓ ${name}`);
    passed++;
  } catch (error) {
    console.log(`  ✗ ${name}\n    Error: ${error.stack}`);
    failed++;
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

const at = minutesAgo => new Date(NOW - minutesAgo * MINUTE).toISOString();
const prompt = minutesAgo => ({ type: 'user', timestamp: at(minutesAgo), cwd: '/work/my-app', message: { role: 'user', content: 'SECRET-PROMPT' } });
const use = (id, name, input) => ({ type: 'assistant', message: { model: 'model-x', stop_reason: 'tool_use', content: [{ type: 'tool_use', id, name, input }] } });
const result = id => ({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, content: 'SECRET-OUTPUT' }] } });
const end = () => ({ type: 'assistant', message: { stop_reason: 'end_turn', content: [{ type: 'text', text: 'SECRET-REPLY' }] } });

function writeAgent(root, id, rows, { minutesAgo = 0, meta, session = 'session-1' } = {}) {
  const dir = path.join(root, 'project', session, 'subagents');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `agent-${id}.jsonl`);
  fs.writeFileSync(file, rows.map(row => typeof row === 'string' ? row : JSON.stringify(row)).join('\n'));
  if (meta) fs.writeFileSync(path.join(dir, `agent-${id}.meta.json`), typeof meta === 'string' ? meta : JSON.stringify(meta));
  const time = new Date(NOW - minutesAgo * MINUTE);
  fs.utimesSync(file, time, time);
}
const load = root => loadAgentActivity({ root, now: NOW });

console.log('\n=== Testing agent-activity.js ===\n');

test('describes a working agent without leaking prompts, commands, output or paths', root => {
  writeAgent(root, 'a1', [
    prompt(3),
    use('t1', 'Read', { file_path: '/home/someone/private/app.js' }), result('t1'),
    use('t2', 'Bash', { command: 'SECRET-COMMAND', description: 'Run the tests' }),
  ], { meta: { agentType: 'code-reviewer', description: 'Review the app' } });
  const agents = load(root);
  assert.strictEqual(agents.length, 1);
  const [agent] = agents;
  assert.strictEqual(agent.state, 'working');
  assert.strictEqual(agent.toolRunning, true);
  assert.strictEqual(agent.type, 'code-reviewer');
  assert.strictEqual(agent.task, 'Review the app');
  assert.strictEqual(agent.project, 'my-app');
  assert.strictEqual(agent.model, 'model-x');
  assert.strictEqual(agent.startedAt, NOW - 3 * MINUTE);
  assert.deepStrictEqual(agent.steps, [{ tool: 'Bash', hint: 'Run the tests' }, { tool: 'Read', hint: 'app.js' }]);
  assert.ok(!/SECRET|someone/.test(JSON.stringify(agents)));
});

test('detects finished agents from the last reply or the metadata', root => {
  writeAgent(root, 'reply', [prompt(1), end()]);
  writeAgent(root, 'meta', [prompt(1)], { meta: { finished: true } });
  assert.deepStrictEqual(load(root).map(a => a.state), ['done', 'done']);
});

test('an agent that receives another message after replying is working again', root => {
  writeAgent(root, 'a1', [prompt(5), end(), prompt(0)]);
  assert.strictEqual(load(root)[0].state, 'working');
});

test('silent agents go quiet, later when a tool is still running', root => {
  writeAgent(root, 'thinking', [prompt(6)], { minutesAgo: 5 });
  writeAgent(root, 'tool', [prompt(6), use('t1', 'Bash', {})], { minutesAgo: 5 });
  writeAgent(root, 'stuck', [prompt(20), use('t1', 'Bash', {})], { minutesAgo: 11 });
  const states = Object.fromEntries(load(root).map(a => [a.id, a.state]));
  assert.deepStrictEqual(states, { thinking: 'quiet', tool: 'working', stuck: 'quiet' });
});

test('tolerates partial lines and broken metadata, and skips old and unrelated files', root => {
  writeAgent(root, 'ok', ['{"half', prompt(1), '{"type":"assis'], { meta: '{broken' });
  writeAgent(root, 'old', [prompt(1)], { minutesAgo: 25 * 60 });
  fs.writeFileSync(path.join(root, 'project', 'session-1', 'subagents', 'notes.jsonl'), '{}');
  const agents = load(root);
  assert.deepStrictEqual(agents.map(a => a.id), ['ok']);
  assert.strictEqual(agents[0].type, 'agent');
});

test('returns nothing when there are no transcripts and honours CLAUDE_CONFIG_DIR', root => {
  assert.deepStrictEqual(load(path.join(root, 'missing')), []);
  assert.strictEqual(getTranscriptsDir({ CLAUDE_CONFIG_DIR: root }), path.join(root, 'projects'));
  assert.strictEqual(getTranscriptsDir({}), path.join(os.homedir(), '.claude', 'projects'));
});

console.log(`\nResults: Passed: ${passed}, Failed: ${failed}`);
process.exit(failed > 0 ? 1 : 0);
