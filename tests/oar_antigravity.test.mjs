import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {execFileSync, spawn} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {antigravityOutput} from '../scripts/antigravity_runtime.mjs';
import {applicationTool} from '../scripts/antigravity_tools.mjs';
import {antigravityRuntime} from '@botiverse/oar/runtimes/antigravity';

const bridge = fileURLToPath(new URL('../scripts/oar_bridge.mjs', import.meta.url));
const webFixture = fileURLToPath(new URL('./fixtures/pi_news_mcp.py', import.meta.url));

test('direct and deferred report tools enforce the same workspace boundary', () => {
  const server = 'newsreader_report', tool = 'report_draft';
  const input = {ServerName: server, ToolName: tool, Arguments: '{}'};
  const expected = 'mcp__newsreader_report__report_draft';
  assert.equal(applicationTool('mcp_newsreader_report_report_draft', [server]), expected);
  assert.equal(applicationTool('call_mcp_tool', [server], JSON.stringify(input)), expected);
  assert.equal(applicationTool('call_mcp_tool', [server], {...input, ServerName: 'nr_assistant'}), undefined);
  assert.equal(applicationTool('call_mcp_tool', [server], {...input, ToolName: 'web_fetch'}), undefined);
  assert.equal(applicationTool('call_mcp_tool', [server], '{'), undefined);
});

async function runBridge(request, env) {
  const child = spawn(process.execPath, [bridge], {env, stdio: ['pipe', 'pipe', 'ignore'], timeout: 30000});
  const closed = new Promise((resolve, reject) => {
    child.once('close', resolve);
    child.once('error', reject);
  });
  child.stdin.end(JSON.stringify(request));
  let output = '';
  for await (const chunk of child.stdout) output += chunk;
  const code = await closed;
  return {code, events: output.trim().split('\n').map(line => JSON.parse(line))};
}

test('installed agy runs isolated turns against a local Gemini service and authorizes only task MCPs', async t => {
  const installation = await antigravityRuntime.installation({timeoutMs: 3000});
  if (installation.kind !== 'available') return t.skip('Antigravity CLI not installed');
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'newsreader-agy-test-'));
  t.after(() => fs.rm(root, {recursive: true, force: true}));
  const gemini = path.join(root, 'source', '.gemini');
  const profile = path.join(gemini, 'antigravity-cli');
  await fs.mkdir(profile, {recursive: true});
  await fs.writeFile(path.join(profile, 'settings.json'), JSON.stringify({modelProvider: 'gemini', setupComplete: true, onboardingComplete: true}));
  const requests = [];
  let call, fault, finishReason = 'STOP';
  const server = http.createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw);
    if (fault) {
      res.writeHead(fault.code, {'content-type': 'application/json'});
      res.end(JSON.stringify({error: fault}));
      return;
    }
    const system = JSON.stringify(body.systemInstruction);
    const main = system?.includes('NewsReader');
    const parts = [{text: 'NEWSREADER_CONNECTION_OK'}];
    if (main) {
      requests.push({body, path: req.url.split('?')[0]});
      if (call) {
        const declarations = body.tools.flatMap(tool => tool.functionDeclarations || []);
        const lazy = declarations.find(tool => tool.name === 'call_mcp_tool');
        const route = /^mcp_(nr_web|nr_assistant|newsreader_report)_(.+)$/u.exec(call.name);
        const args = {...call.args};
        delete args.toolSummary;
        parts[0] = {functionCall: route && lazy && !declarations.some(tool => tool.name === call.name)
          ? {name:lazy.name,args:{ServerName:route[1],ToolName:route[2],Arguments:JSON.stringify(args)}}
          : call};
        call = undefined;
      }
    }
    const reply = {candidates: [{content: {role: 'model', parts}, finishReason}],
      usageMetadata: {promptTokenCount: 20, candidatesTokenCount: 8, totalTokenCount: 28}};
    res.writeHead(200, {'content-type': 'text/event-stream'});
    res.end('data: ' + JSON.stringify(reply) + '\n\n');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const env = {PATH: process.env.PATH, HOME: path.dirname(gemini), GEMINI_HOME: gemini,
    OAR_ANTIGRAVITY_BIN: installation.command, SSH_CONNECTION: '127.0.0.1 1 127.0.0.1 2',
    GEMINI_API_KEY: 'test-only', GOOGLE_API_KEY: '', GOOGLE_GEMINI_BASE_URL: 'http://127.0.0.1:' + server.address().port};
  await fs.mkdir(path.join(root, '.git', 'objects'), {recursive: true});
  await fs.mkdir(path.join(root, '.git', 'refs', 'heads'), {recursive: true});
  await fs.writeFile(path.join(root, '.git', 'HEAD'), 'ref: refs/heads/main\n');
  await fs.writeFile(path.join(root, 'AGENTS.md'), 'NR_AGY_ANCESTOR_TEST_RULE');
  const state = path.join(root, 'state');
  const request = {runtime: 'antigravity', provider: 'antigravity', model: 'gemini-3.1-pro',
    task: 'connection_test', state_dir: state, cwd: root, prompt: 'Reply NEWSREADER_CONNECTION_OK.', resume_prompt: ''};
  const toolNames = () => requests.at(-1).body.tools.flatMap(entry => entry.functionDeclarations.map(tool => tool.name));
  const result = await runBridge(request, env);
  assert.equal(result.code, 0, JSON.stringify(result.events));
  assert.equal(result.events.at(-1).answer, 'NEWSREADER_CONNECTION_OK');
  assert.doesNotMatch(JSON.stringify(requests), /NR_AGY_ANCESTOR_TEST_RULE/u);
  assert.deepEqual(toolNames().sort(), ['manage_task', 'send_message']);
  assert.deepEqual(await fs.readdir(state), []);
  assert.deepEqual(await fs.readdir(profile), ['settings.json']);

  const receipt = path.join(root, 'evidence');
  const python = execFileSync('python3', ['-c', 'import sys; print(sys.executable)'], {encoding: 'utf8'}).trim();
  const web = {command: python, args: [webFixture, '--managed', '--evidence', receipt]};
  call = {name: 'mcp_nr_web_web_search', args: {query: 'fixture news', toolSummary: 'Test search'}};
  const researched = await runBridge({...request, task: 'web_research', web_tools: web}, env);
  assert.equal(researched.code, 0, JSON.stringify(researched.events));
  assert.ok(toolNames().includes('mcp_nr_web_web_search'), JSON.stringify(toolNames()));
  assert.equal(await fs.readFile(receipt, 'utf8'), 'web_search\n');
  assert.ok(researched.events.some(event => event.tool === 'mcp__nr_web__web_search' && event.success));
  assert.match(JSON.stringify(requests.at(-1).body.contents), /synthetic-search-evidence/u);
  assert.deepEqual(await fs.readdir(state), []);

  call = {name: 'mcp_nr_assistant_web_fetch', args: {url: 'https://example.test', toolSummary: 'Test assistant tool'}};
  const assistantRequest = {...request, task: 'personal_assistant', system_instructions: 'NR_ASSISTANT_IDENTITY',
    prompt: 'NR_VISIBLE_HISTORY. New question.', web_tools: web, nr_tools: web};
  delete assistantRequest.resume_prompt;
  const assisted = await runBridge(assistantRequest, env);
  assert.equal(assisted.code, 0, JSON.stringify(assisted.events));
  assert.match(JSON.stringify(requests.at(-1).body.systemInstruction), /NR_ASSISTANT_IDENTITY/u);
  assert.match(JSON.stringify(requests.at(-1).body.contents), /NR_VISIBLE_HISTORY/u);
  assert.equal(await fs.readFile(receipt, 'utf8'), 'web_search\nweb_fetch\n');
  assert.equal(assisted.events.find(event => event.type === 'oar_session').resumed, false);
  assert.deepEqual(await fs.readdir(state), []);

  const report = {...request, task:'report', output_tokens:32768, delegation:false};
  const written = await runBridge(report, env);
  assert.equal(written.code, 0, JSON.stringify(written.events));
  assert.equal(written.events.at(-1).usage.output, 8);
  assert.ok(!toolNames().some(name => name.startsWith('mcp_')));
  const capped = await runBridge({...report, output_tokens:4}, env);
  assert.equal(capped.events.at(-1).error, 'report_output_truncated');
  call = {name:'mcp_newsreader_report_report_status', args:{query:'state', toolSummary:'Check report status'}};
  const coordinated = await runBridge({...report, nr_tools:{command:python,args:[webFixture,'--report','--evidence',receipt],enabled_tools:['report_status']}}, env);
  assert.equal(coordinated.code, 0, JSON.stringify(coordinated.events));
  assert.ok(toolNames().includes('mcp_newsreader_report_report_status'), JSON.stringify(toolNames()));
  assert.ok(coordinated.events.some(event => event.tool === 'mcp__newsreader_report__report_status'));
  assert.match(await fs.readFile(receipt,'utf8'), /report_status\n$/u);
  finishReason = 'MAX_TOKENS';
  const truncated = await runBridge(report, env);
  assert.equal(truncated.events.at(-1).error, 'report_output_truncated', JSON.stringify(truncated.events));
  finishReason = 'STOP';

  call = {name: 'manage_task', args: {Action: 'list'}};
  const rejected = await runBridge(request, env);
  const toolReturn = requests.at(-1).body.contents.flatMap(message => message.parts).find(part => part.functionResponse);
  assert.match(JSON.stringify(toolReturn), /Tool unavailable for this NewsReader task/u);
  assert.equal(rejected.code, 1);
  assert.equal(rejected.events.at(-1).error, 'oar_tools_not_allowed');
  assert.deepEqual(await fs.readdir(state), []);

  const oversized = await runBridge({...request, prompt: 'a'.repeat(185001)}, env);
  assert.equal(oversized.code, 1);
  assert.equal(oversized.events.at(-1).error, 'oar_input_too_large');
  for (const [code, status, message, expected] of [
    [401, 'UNAUTHENTICATED', 'PRIVATE_PROVIDER_DETAIL', 'oar_auth_required'],
    [429, 'RESOURCE_EXHAUSTED', 'QUOTA_EXHAUSTED: PRIVATE_PROVIDER_DETAIL', 'oar_quota'],
  ]) {
    fault = {code, status, message, details: [{'@type': 'type.googleapis.com/google.rpc.ErrorInfo',
      domain: 'synthetic.invalid', reason: code === 429 ? 'QUOTA_EXHAUSTED' : 'invalid_token'}]};
    const failed = await runBridge(request, env);
    assert.equal(failed.code, 1);
    assert.equal(failed.events.at(-1).error, expected);
    assert.doesNotMatch(JSON.stringify(failed.events), /PRIVATE_PROVIDER_DETAIL|executor error/u);
  }
});

test('Antigravity diagnostics split across native text updates stay private', () => {
  const events = [];
  const output = antigravityOutput(event => events.push(event));
  for (const chunk of ['Part one.\n⚠', ' API error (attempt 1): Error 503, Message: PRIVATE.\n', 'PRIVATE continuation, Status: UNAVAILABLE, Details: []\nRecovered.\n']) output.text(chunk);
  assert.equal(output.completed(), 'Part one.\nRecovered.\n');
  output.text('Ordinary inline ⚠ agent executor error: quoted as text.\n');
  assert.match(output.completed(), /quoted as text/u);
  events.length = 0;
  for (const chunk of ['⚠', ' agent exe', 'cutor error: generating and executing: Error 401,', ' Message: PRIVATE.\n']) output.text(chunk);
  assert.throws(() => output.completed(), /oar_auth_required/u);
  assert.doesNotMatch(JSON.stringify(events), /PRIVATE|executor error|API error/u);
});
