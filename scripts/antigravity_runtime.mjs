import fs from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {applicationTool} from './antigravity_tools.mjs';
import {antigravityRuntime} from '@botiverse/oar/runtimes/antigravity';
import {promptAndWait} from '@botiverse/oar/observe';
import {antigravityInstallation, prepareAntigravityEnv, prepareAntigravityWorkspace} from './antigravity_models.mjs';
import {classifiedFailure, researchBudget, toolEvents, webInstructions} from './oar_tool_events.mjs';
import {reportEvents} from './oar_report.mjs';

function providerFailure(text) {
  if (/^⚠️? agent executor error: generating and executing: A response attempt was discarded because its combined reasoning and output exceeded the output token limit[.\s]*$/u.test(text)) return 'oar_incomplete_answer';
  const status = /Error (\d{3}),/u.exec(text)?.[1];
  if (status === '401' || status === '403') return 'oar_auth_required';
  if (status === '404') return 'oar_model_unavailable';
  if (status === '429') return /QUOTA_EXHAUSTED/iu.test(text) ? 'oar_quota' : 'oar_rate_limited';
  if (status === '503') return 'oar_overloaded';
  return 'oar_turn_failed';
}

export function antigravityOutput(emit) {
  let answer = '', pending = '', failure = '', retry = '', lineStart = true;
  function publish(text) {
    if (!text) return;
    if (text.trim()) retry = '';
    answer += text;
    emit({type: 'text_delta', delta: text});
  }
  function flush(final = false) {
    if (/^⚠️? agent executor error:/u.test(pending)) {
      failure = providerFailure(pending);
    } else if (/^⚠️? API error \(attempt \d+\):/u.test(pending)) {
      if (!final && /: Error \d{3}, Message:/u.test(pending) && !/, Status: [A-Z_]+, Details: \[[\s\S]*\]\s*$/u.test(pending)) return;
      retry = providerFailure(pending);
      emit({type: 'oar_progress', phase: 'retrying'});
    } else {
      publish(pending);
    }
    pending = '';
  }
  return {
    text(delta) {
      for (const part of delta.match(/[^\n]*\n|[^\n]+$/gu) || []) {
        if (failure) return;
        const complete = part.endsWith('\n');
        if (pending || lineStart && part.startsWith('⚠')) {
          pending += part;
          if (complete) flush();
        } else {
          publish(part);
        }
        lineStart = complete;
      }
    },
    toolStarted() {
      flush(true);
      answer = '';
      lineStart = true;
    },
    completed() {
      flush(true);
      if (failure || retry) throw new Error(failure || retry);
      return answer;
    },
  };
}

async function prepareWorkspace(directory, servers) {
  const cwd = await prepareAntigravityWorkspace(directory);
  const agents = path.join(cwd, '.agents', 'agents');
  await fs.mkdir(agents, {recursive: true, mode: 0o700});
  const agent = [
    '---', 'name: newsreader', 'description: NewsReader', 'mainAgent: true', 'subagent: false',
    'model: inherit', 'tools: [send_message]', 'commandExecutionPolicy: off',
    'inheritCustomizations: true', 'inheritMcp: ' + Boolean(servers.length),
    '---', '按照当前 NewsReader 任务的要求回答。', '',
  ];
  await fs.writeFile(path.join(agents, 'newsreader.md'), agent.join('\n'), {mode: 0o600});
  const command = process.platform === 'win32' ? '"%NR_AGY_NODE%" "%NR_AGY_POLICY%"' : '"$NR_AGY_NODE" "$NR_AGY_POLICY"';
  const hook = {type: 'command', command: [command, ...servers.map(server => server.name)].join(' ')};
  await fs.writeFile(path.join(cwd, '.agents', 'hooks.json'), JSON.stringify({
    newsreader: {enabled: true, PreToolUse: [{matcher: '.*', hooks: [hook]}]},
  }), {mode: 0o600});
  return cwd;
}

export async function runAntigravity(request, directory, emit, signal) {
  const report = request.task === 'report';
  if (request.resume || request.delegation || request.nr_tools && !report && request.task !== 'personal_assistant') {
    throw new Error('oar_invalid_request');
  }
  if (!request.prompt?.trim()) throw new Error('oar_invalid_session');
  if (Buffer.byteLength(request.prompt, 'utf8') > 185_000) throw new Error('oar_input_too_large');
  if (request.provider !== 'antigravity' || !request.model.trim()) throw new Error('oar_model_unavailable');
  const installation = await antigravityInstallation();
  const servers = [];
  if (request.web_tools) servers.push({...request.web_tools, name: 'nr_web', enabled_tools: ['web_search', 'web_fetch']});
  if (request.nr_tools) servers.push({...request.nr_tools, name: report ? 'newsreader_report' : 'nr_assistant'});
  const names = servers.map(server => server.name);
  const cwd = await prepareWorkspace(directory, servers);
  const env = await prepareAntigravityEnv(directory, {mcpServers: names});
  const eager = {}, sessionServers = [];
  for (const {name, command, args, enabled_tools: tools} of servers) {
    if (tools === undefined) {
      sessionServers.push({name, command, args});
      continue;
    }
    if (!Array.isArray(tools) || !tools.length || tools.some(tool => typeof tool !== 'string' ||
        !applicationTool('mcp_' + name + '_' + tool, [name]))) throw new Error('oar_invalid_request');
    eager[name] = {command, args, enabledTools: tools, tools: Object.fromEntries(tools.map(tool => [tool, {eager: true}]))};
  }
  if (Object.keys(eager).length) {
    const config = path.join(env.GEMINI_HOME, 'config');
    await fs.mkdir(config, {recursive: true, mode: 0o700});
    await fs.writeFile(path.join(config, 'mcp_config.json'), JSON.stringify({mcpServers: eager}), {mode: 0o600});
  }
  env.NR_AGY_NODE = process.execPath;
  env.NR_AGY_POLICY = fileURLToPath(new URL('./antigravity_tools.mjs', import.meta.url));
  env.DEEPSEEK_API_KEY = null;
  const instructions = [request.system_instructions, request.web_tools && webInstructions].filter(Boolean).join('\n\n');
  const options = {cwd, env, model: request.model, mcpServers: sessionServers,
    launchArgs: ['--agent', 'newsreader', '--dangerously-skip-permissions=false', '--sandbox', '--disable-telemetry'],
    ...(instructions ? {appendSystemPrompt: instructions} : {}),
    ...(request.reasoning_effort ? {effort: request.reasoning_effort} : {})};
  const output = antigravityOutput(emit);
  let session, budget, unsubscribe, answer, reportObserver, toolViolation = false;
  try {
    if (signal.aborted) throw new Error('oar_stopped');
    session = await antigravityRuntime.session(installation, options);
    if (signal.aborted) throw new Error('oar_stopped');
    emit({type: 'oar_session', id: session.id, resumed: false, runtime: 'oar-antigravity'});
    budget = researchBudget(session, request, emit);
    reportObserver = reportEvents(session, request, emit);
    const forwardTool = toolEvents(emit, request.task === 'web_research');
    unsubscribe = session.events(event => {
      if (signal.aborted || event.agentPath?.length) return;
      budget.event(event);
      if (event.kind === 'usage') reportObserver.event(event);
      if (event.kind === 'text_delta') {
        output.text(event.text);
      } else if (event.kind === 'tool_call_started') {
        output.toolStarted();
        const tool = applicationTool(event.tool, names, event.input);
        if (!tool) toolViolation = true;
        forwardTool({...event, tool: tool || 'unknown'});
      } else if (event.kind === 'tool_call_ended') {
        forwardTool(event);
      }
    });
    const result = await promptAndWait(session, request.prompt, {signal});
    if (signal.aborted) throw new Error('oar_stopped');
    if (toolViolation) throw new Error('oar_tools_not_allowed');
    if (result.kind !== 'ended' || result.outcome?.kind !== 'completed') {
      const failure = result.result?.failure ?? result.outcome?.failure;
      const fallback = ['auth', 'unauthenticated'].includes(failure) ? 'oar_auth_required'
        : failure === 'limit_reached' ? (report ? 'report_output_truncated' : 'oar_incomplete_answer') : 'oar_turn_failed';
      throw new Error(classifiedFailure(failure) || fallback);
    }
    answer = output.completed();
    if (!answer.trim()) throw new Error('oar_empty_answer');
    if (report) {
      const count = reportObserver.metadata().usage.output;
      if (!Number.isSafeInteger(count) || count < 1) throw new Error('oar_turn_failed');
      if (count > request.output_tokens) throw new Error('report_output_truncated');
    }
  } catch (error) {
    if (report && error.message === 'oar_incomplete_answer') throw new Error('report_output_truncated');
    if (error.name === 'ModelConfirmationError' || error.option === 'effort') throw new Error('oar_model_unavailable');
    throw error;
  } finally {
    unsubscribe?.();
    budget?.close();
    await session?.dispose();
  }
  if (signal.aborted) throw new Error('oar_stopped');
  emit({type: 'oar_result', outcome: 'completed', answer, ...reportObserver.metadata()});
  return true;
}
