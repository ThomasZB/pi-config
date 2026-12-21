import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

// One user prompt. A real shell waits for idle, then its result prompts a real Pi child.
// A denied command finishes while the parent is busy. Only model responses are scripted.
test('background wakes idle Pi, returns subagent output and respects bash hooks', { timeout: 25000 }, async t => {
	const root = mkdtempSync(join(tmpdir(), 'pi-wake-'));
	const requests = [];
	const steps = new Map([
		[1, { command: 'echo monitor-ready; while [ ! -f release ]; do sleep 0.05; done; printf shell-result', monitor: true, timeout: 10 }],
		[3, { action: 'list' }],
		[5, { agent: 'worker', task: 'check-fixture' }],
		[7, { command: 'touch forbidden' }],
	]);
	let children = 0;
	let offered = [];
	const server = createServer(async (req, res) => {
		let data = '';
		for await (const chunk of req) data += chunk;
		const body = JSON.parse(data);
		const child = JSON.stringify(body.messages.at(-1)).includes('Task: check-fixture');
		if (!child && !requests.length) offered = body.tools?.map(tool => tool.function.name) ?? [];
		if (child) children++;
		else requests.push(body.messages.at(-1));
		const n = requests.length;
		const step = !child && steps.get(n);
		res.writeHead(200, { 'Content-Type': 'text/event-stream' });
		const send = (delta, finish_reason = null) => res.write(`data: ${JSON.stringify({ id:'chatcmpl-test', model:body.model,
			object:'chat.completion.chunk', created:1, choices:[{index:0, delta, finish_reason}] })}\n\n`);
		if (step) {
			send({ role:'assistant', tool_calls:[{index:0, id:`call_${n}`, type:'function',
				function:{ name:'background', arguments:JSON.stringify(step) }}] });
			send({}, 'tool_calls');
		} else {
			send({ role:'assistant', content:child ? 'worker-result' : 'Done.' });
			send({}, 'stop');
		}
		res.end('data: [DONE]\n\n');
	});
	await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
	writeFileSync(join(root, 'models.json'), JSON.stringify({providers:{localtest:{apiKey:'dummy',api:'openai-completions',
		baseUrl:`http://127.0.0.1:${server.address().port}/v1`,models:[{id:'fixture',name:'Test',contextWindow:64000,maxTokens:4096}]}}}));
	mkdirSync(join(root, 'agents'));
	writeFileSync(join(root, 'agents/worker.md'), '---\nname: worker\ndescription: test\ntools: read\n---\nReport the fixture.');
	writeFileSync(join(root, 'gate.ts'), `export default pi => pi.on('tool_call', e => {
		if (e.toolName === 'bash' && e.input.command === 'touch forbidden') return {block:true, reason:'fixture-denied'};
	});`);
	const extension = name => fileURLToPath(new URL(`../extensions/${name}`, import.meta.url));
	const proc = spawn(process.env.PI_BIN || 'pi', ['--mode','rpc','--provider','localtest','--model','fixture','-ne',
		'-e',extension('background.ts'),'-e',extension('subagent/index.ts'),'-e',join(root,'gate.ts'),
		'-nc','-ns','-np'], {cwd:root,
		env:{PATH:process.env.PATH,HOME:root,PI_CODING_AGENT_DIR:root,PI_SKIP_VERSION_CHECK:'1'}});
	t.after(() => {
		proc.kill(); server.close(); server.closeAllConnections(); rmSync(root, {recursive:true,force:true});
	});
	proc.stderr.on('data', d => t.diagnostic(String(d).slice(0,500)));
	proc.stdin.write(JSON.stringify({type:'prompt',message:'Check the fixture.'})+'\n');
	for await (const line of createInterface({input:proc.stdout,signal:t.signal})) {
		const event = JSON.parse(line);
		if (event.type === 'extension_error' || event.success === false) assert.fail(line);
		if (event.type !== 'agent_settled') continue;
		assert.ok(offered.includes('background'), JSON.stringify(offered));
		if (requests.length === 2) {
			assert.match(JSON.stringify(requests[1]), /Started #1/);
		} else if (requests.length === 4) {
			assert.match(JSON.stringify(requests[2]), /still running.*monitor-ready/);
			assert.match(JSON.stringify(requests[3]), /#1 .*monitor-ready/);
			writeFileSync(join(root,'release'), '');
		} else if (requests.length === 6) {
			assert.match(JSON.stringify(requests[4]), /shell-result/);
			assert.match(JSON.stringify(requests[5]), /Started #2/);
		} else {
			assert.equal(requests.length, 9, JSON.stringify(requests));
			assert.equal(children, 1);
			assert.match(JSON.stringify(requests[6]), /worker-result/);
			assert.match(JSON.stringify(requests[8]), /fixture-denied/);
			assert.equal(existsSync(join(root,'forbidden')), false);
			return;
		}
	}
	assert.fail('Pi exited before delivery');
});
