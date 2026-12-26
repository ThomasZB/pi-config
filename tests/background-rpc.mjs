import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

// Only model responses are scripted. Hold the first two jobs until Pi is idle.
test('background wakes once for idle jobs and delivers busy results before the next request', { timeout: 25000 }, t => runFixture(t, false));
test('monitored Bash wakes the model for output and delivers completion once after unsubscribe', { timeout: 30000 }, t => runFixture(t, true));

async function runFixture(t, monitored) {
	const root = mkdtempSync(join(tmpdir(), 'pi-wake-'));
	const requests = [];
	const releaseWorker = Promise.withResolvers();
	const redirected = Promise.withResolvers();
	const childRequests = [];
	const wait = 'while [ ! -f release ]; do sleep 0.02; done';
	const steps = monitored ? new Map([
		[1, [{ command: `while [ ! -f release ]; do echo progress-"ready"; sleep 0.2; done; printf monitor-"done"`, monitor: true, timeout: 25 }]],
		[3, [{ action: 'unsubscribe', id: 1 }]],
	]) : new Map([
		[1, [
			{ tool: 'research', action: 'update', focus: 'find fixture regression' },
			{ command: `echo monitor-ready; ${wait}; printf shell-one`, timeout: 10 },
			{ command: `${wait}; printf shell-two`, timeout: 10 },
		]],
		[3, [{ agent: 'worker', task: 'check-fixture' }]],
		[5, [{ action: 'send', id: 3, message: 'check-alternate' }]],
		[7, [{ tool: 'research', action: 'close' }, { command: 'touch forbidden' }, { command: 'printf busy-result' }, { tool: 'bash', command: 'sleep 0.3' }]],
	]);
	let children = 0;
	let offered = [];
	const server = createServer(async (req, res) => {
		let data = '';
		for await (const chunk of req) data += chunk;
		const body = JSON.parse(data);
		const child = JSON.stringify(body.messages).includes('Task: check-fixture');
		if (!child && !requests.length) offered = body.tools?.map(tool => tool.function.name) ?? [];
		if (child) {
			children++;
			childRequests.push(body);
			await releaseWorker.promise;
			if (children === 2) await redirected.promise;
		} else requests.push(body.messages);
		const n = requests.length;
		const step = child ? children === 1 ? [{ tool: 'report', message: 'unexpected-evidence' }] : undefined : steps.get(n);
		res.writeHead(200, { 'Content-Type': 'text/event-stream' });
		const send = (delta, finish_reason = null) => res.write(`data: ${JSON.stringify({ id:'chatcmpl-test', model:body.model,
			object:'chat.completion.chunk', created:1, choices:[{index:0, delta, finish_reason}] })}\n\n`);
		if (step) {
			send({ role:'assistant', tool_calls:step.map(({ tool = 'background', ...args }, index) => ({index, id:`call_${n}_${index}`, type:'function',
				function:{ name:tool, arguments:JSON.stringify(args) }})) });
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
		'-e',extension('background.ts'),'-e',extension('research.ts'),'-e',extension('subagent/index.ts'),'-e',join(root,'gate.ts'),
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
		const last = JSON.stringify(requests.at(-1));
		if (monitored) {
			if (requests.length === 2) {
				assert.match(last, /Started #1/);
			} else if (requests.length === 4) {
				const progress = JSON.stringify(requests[2].at(-1));
				assert.match(progress, /still running/);
				assert.match(progress, /progress-ready/);
				assert.match(JSON.stringify(requests[3].at(-1)), /Unsubscribed #1\./);
				writeFileSync(join(root,'release'), '');
			} else {
				assert.equal(requests.length, 5);
				assert.match(JSON.stringify(requests[4].at(-1)), /finished.*monitor-done/);
				assert.equal((last.match(/monitor-done/g) ?? []).length, 1);
				return;
			}
			continue;
		}
		if (requests.length === 2) {
			const initial = JSON.stringify(requests[0]);
			assert.match(initial, /Start research automatically/);
			assert.match(initial, /own `worker`.*`scout`/);
			assert.doesNotMatch(initial, /Use parallel scouts/);
			assert.match(last, /Started #1.*Started #2/);
			assert.match(last, /Lead the investigation/);
			writeFileSync(join(root,'release'), '');
		} else if (requests.length === 4) {
			assert.match(JSON.stringify(requests[2]), /finished.*shell-one/);
			assert.match(JSON.stringify(requests[2]), /finished.*shell-two/);
			assert.match(last, /Started #3/);
			releaseWorker.resolve();
		} else if (requests.length === 6) {
			assert.match(JSON.stringify(requests[4]), /interim report.*unexpected-evidence/);
			assert.match(last, /Queued for #3/);
			redirected.resolve();
		} else {
			assert.equal(requests.length, 8, 'finished jobs must not each start a follow-up');
			assert.ok(childRequests[0].tools.some(t => t.function.name === 'report'));
			assert.match(JSON.stringify(childRequests.at(-1).messages), /check-alternate/);
			assert.match(JSON.stringify(requests[6]), /worker-result/);
			assert.equal((last.match(/Lead the investigation/g) ?? []).length, 1);
			for (const [i, messages] of requests.entries()) if (i) assert.deepEqual(messages.slice(0, requests[i - 1].length), requests[i - 1], "earlier messages must not change");
			assert.match(last, /Started #4.*Started #5/);
			assert.match(last, /failed.*fixture-denied/);
			assert.match(last, /finished.*busy-result/);
			assert.doesNotMatch(last, /still running/);
			assert.equal((last.match(/Background #\d+ \(/g) ?? []).length, 6);
			assert.equal(existsSync(join(root,'forbidden')), false);
			return;
		}
	}
	assert.fail('Pi exited before delivery');
}
