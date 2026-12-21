import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

test('Pi loads the Scout guard in a real child and reserves the last turn for the answer', async t => {
	const root = mkdtempSync(join(tmpdir(), 'pi-scout-'));
	const requests = [];
	const server = createServer(async (req, res) => {
		let data = '';
		for await (const chunk of req) data += chunk;
		const body = JSON.parse(data);
		requests.push(body);
		const step = requests.length;
		const call = step === 1 ? ['subagent', { agent: 'scout', task: 'read example.txt' }]
			: step === 2 ? ['read', { path: 'example.txt' }] : undefined;
		const delta = call ? { tool_calls: [{ index: 0, id: `call_${step}`, type: 'function',
			function: { name: call[0], arguments: JSON.stringify(call[1]) } }] } : { content: step === 3 ? 'scout-answer' : 'done' };
		res.writeHead(200, { 'Content-Type': 'text/event-stream' });
		const send = (delta, finish_reason = null) => res.write(`data: ${JSON.stringify({ id: 'chatcmpl-test', model: body.model,
			object: 'chat.completion.chunk', created: 1, choices: [{ index: 0, delta, finish_reason }] })}\n\n`);
		send({ role: 'assistant', ...delta });
		send({}, call ? 'tool_calls' : 'stop');
		res.end('data: [DONE]\n\n');
	});
	t.after(() => { server.close(); server.closeAllConnections(); rmSync(root, { recursive: true, force: true }); });
	await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
	writeFileSync(join(root, 'models.json'), JSON.stringify({ providers: { localtest: { apiKey: 'dummy', api: 'openai-completions',
		baseUrl: `http://127.0.0.1:${server.address().port}/v1`, models: [{ id: 'fixture', name: 'Test', contextWindow: 64000, maxTokens: 4096 }] } } }));
	writeFileSync(join(root, 'settings.json'), JSON.stringify({ fastModel: 'localtest/fixture', subagent: { scout: { maxTurns: 2 } } }));
	mkdirSync(join(root, 'agents'));
	writeFileSync(join(root, 'agents/scout.md'), '---\nname: scout\ndescription: fixture\ntools: read\nmodel: fast\n---\nReport the fixture.');
	writeFileSync(join(root, 'example.txt'), 'fixture-evidence');
	const extension = fileURLToPath(new URL('../extensions/subagent/index.ts', import.meta.url));
	const run = promisify(execFile)(process.env.PI_BIN || 'pi', ['-p', '--mode', 'json', '--provider', 'localtest',
		'--model', 'fixture', '-ne', '-e', extension, '-nc', '-ns', '-np', '--no-session', 'Run the scout.'], {
		cwd: root, timeout: 15000, env: { PATH: process.env.PATH, HOME: root, PI_CODING_AGENT_DIR: root, PI_SKIP_VERSION_CHECK: '1' },
	});
	run.child.stdin.end();
	const { stdout, stderr } = await run;
	assert.equal(requests.length, 4, stderr + stdout.slice(-1800));
	assert.deepEqual(requests[1].tools.map(tool => tool.function.name), ['read']);
	assert.equal(requests[2].tools?.length ?? 0, 0);
	assert.match(JSON.stringify(requests[2].messages), /fixture-evidence.*Finish now/);
	assert.match(JSON.stringify(requests[3].messages.at(-1)), /scout-answer/);
	assert.doesNotMatch(JSON.stringify(requests[3].messages), /Finish now/);
});
