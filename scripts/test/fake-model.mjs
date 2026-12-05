#!/usr/bin/env node
// TEST TOOL ONLY. A scripted Anthropic-compatible Messages endpoint so the real Claude Code
// CLI can be exercised end to end without a subscription. It is never used by the workspace
// itself: the engine only talks to it when started with ANTHROPIC_BASE_URL pointing here and
// WORKBENCH_AGENT_ENV_PASSTHROUGH naming that variable (see scripts/test/e2e.mjs).
//
// POST /__scenario { "calls": [{ "tool": "Write", "input": {...} }, ...], "answer": "text" }
// sets what the model does on the next run: each request that carries tools gets the next
// scripted tool call; when the calls are used up it answers with the text.
// GET /__system returns the system prompts, newest prompt text, model ids and tool names sent
// since the scenario was set, so a test can check which instructions and model the agent used.
// "fail": { "models": ["opus"], "status": 400, "message": "..." } refuses requests for those
// models the way a usage limit or a missing model does.
import http from 'node:http';

const port = Number(process.argv[2] || 4599);
let scenario = { calls: [], answer: 'Done.' };
let cursor = 0;
const log = [];
let systems = [];
let prompts = [];
let models = [];
let lastBody = null;
let tools = [];

const server = http.createServer((req, res) => {
  let data = '';
  req.on('data', (chunk) => { data += chunk; });
  req.on('end', () => {
    if (req.url === '/__scenario' && req.method === 'POST') {
      scenario = JSON.parse(data);
      cursor = 0;
      log.length = 0;
      systems = [];
      prompts = [];
      models = [];
      tools = [];
      res.writeHead(200, { 'content-type': 'application/json' }).end('{"ok":true}');
      return;
    }
    if (req.url === '/__system') {
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ systems, prompts, models, tools }));
      return;
    }
    if (req.url === '/__last') {
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(lastBody));
      return;
    }
    if (req.url === '/__log') {
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(log));
      return;
    }
    if (!req.url.startsWith('/v1/messages')) { res.writeHead(404).end(); return; }
    const body = JSON.parse(data || '{}');
    if (body.tools?.length) {
      models.push(body.model ?? null);
      lastBody = body;
      tools.push((body.tools ?? []).map((tool) => ({ name: tool.name, description: String(tool.description ?? '').slice(0, 4000) })));
      systems.push(body.system ?? null);
      // The newest text the owner's side sent (the prompt, not a tool result)
      const texts = (body.messages ?? []).filter((m) => m.role === 'user').flatMap((m) => (typeof m.content === 'string' ? [m.content] : (m.content ?? []).filter((b) => b.type === 'text').map((b) => b.text)));
      prompts.push(texts[texts.length - 1] ?? null);
    }
    const refuse = scenario.fail && body.tools?.length && (scenario.fail.models ?? []).some((name) => String(body.model ?? '').includes(name));
    if (refuse) {
      const status = scenario.fail.status ?? 400;
      res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify({ type: 'error', error: { type: status === 404 ? 'not_found_error' : 'invalid_request_error', message: scenario.fail.message ?? 'refused' } }));
      return;
    }
    const last = body.messages?.[body.messages.length - 1];
    const blocks = Array.isArray(last?.content) ? last.content : [];
    for (const block of blocks) if (block.type === 'tool_result') log.push({ tool_result: typeof block.content === 'string' ? block.content : JSON.stringify(block.content), is_error: Boolean(block.is_error) });
    const toolNames = (body.tools ?? []).map((tool) => tool.name);
    const next = scenario.calls[cursor];
    const useTool = next && toolNames.includes(next.tool);
    if (useTool) cursor += 1;
    const id = 'msg_' + Date.now() + Math.random().toString(16).slice(2, 8);
    const base = { id, type: 'message', role: 'assistant', model: body.model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } };
    const text = scenario.answer || 'Done.';
    if (!body.stream) {
      const content = useTool ? [{ type: 'tool_use', id: 'toolu_' + id.slice(4), name: next.tool, input: next.input }] : [{ type: 'text', text }];
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ ...base, content, stop_reason: useTool ? 'tool_use' : 'end_turn' }));
      return;
    }
    const events = [{ type: 'message_start', message: base }];
    if (useTool) {
      events.push(
        { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'toolu_' + id.slice(4), name: next.tool, input: {} } },
        { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: JSON.stringify(next.input) } },
        { type: 'content_block_stop', index: 0 },
        { type: 'message_delta', delta: { stop_reason: 'tool_use', stop_sequence: null }, usage: { output_tokens: 1 } },
      );
    } else {
      events.push(
        { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
        ...text.match(/.{1,24}/gs).map((piece) => ({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: piece } })),
        { type: 'content_block_stop', index: 0 },
        { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 1 } },
      );
    }
    events.push({ type: 'message_stop' });
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    for (const event of events) res.write('event: ' + event.type + '\ndata: ' + JSON.stringify(event) + '\n\n');
    res.end();
  });
});
server.listen(port, '127.0.0.1', () => console.log(`fake model on http://127.0.0.1:${port}`));
