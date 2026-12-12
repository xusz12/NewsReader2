import {fileURLToPath} from 'node:url';
import path from 'node:path';

export function applicationTool(name, servers, input) {
  if (name === 'call_mcp_tool') {
    let args = input;
    try { if (typeof args === 'string') args = JSON.parse(args); }
    catch { return; }
    if (!servers.includes(args?.ServerName) || typeof args.ToolName !== 'string') return;
    name = 'mcp_' + args.ServerName + '_' + args.ToolName;
  }
  if (servers.includes('nr_web') && /^mcp_nr_web_web_(?:fetch|search)$/u.test(name)) {
    return 'mcp__nr_web__' + name.slice('mcp_nr_web_'.length);
  }
  if (servers.includes('nr_assistant') && /^mcp_nr_assistant_[a-z0-9_]+$/u.test(name)) {
    return 'mcp__nr_assistant__' + name.slice('mcp_nr_assistant_'.length);
  }
  if (servers.includes('newsreader_report') && /^mcp_newsreader_report_report_(?:status|source|sources|events|review|plan|draft|finish)$/u.test(name)) {
    return 'mcp__newsreader_report__' + name.slice('mcp_newsreader_report_'.length);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  let allowed = false;
  try {
    let input = '';
    for await (const chunk of process.stdin) input += chunk;
    const event = JSON.parse(input);
    allowed = event.hookEventName === 'PreToolUse' && Boolean(applicationTool(event.toolCall?.name, process.argv.slice(2), event.toolCall?.args));
  } catch {}
  console.log(JSON.stringify({decision: allowed ? 'allow' : 'deny', reason: allowed ? undefined : 'Tool unavailable for this NewsReader task'}));
}
