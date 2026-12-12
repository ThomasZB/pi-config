import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

// Real Pi lifecycle, temporary home, no credentials or external model.
test('Pi continues three rounds, then ordinary chat stays idle', { timeout: 20000 }, async t => {
 const root = mkdtempSync(join(tmpdir(), 'pi-loop-'));
 let calls = 0;
 const server = createServer(async (req, res) => {
  let text = '';
  for await (const chunk of req) text += chunk;
  const body = JSON.parse(text);
  calls++;
  const answer = `result ${calls}\nRESEARCH_NEXT: step ${calls+1}`;
  res.writeHead(200, {'Content-Type':'text/event-stream'});
  const send = (delta, finish_reason=null) => res.write(`data: ${JSON.stringify({id:'chatcmpl-test',model:body.model,object:'chat.completion.chunk',created:1,choices:[{index:0,delta,finish_reason}]})}\n\n`);
  send({role:'assistant',content:answer}); send({},'stop'); res.end('data: [DONE]\n\n');
 });
 await new Promise(resolve => server.listen(0,'127.0.0.1',resolve));
 writeFileSync(join(root,'models.json'), JSON.stringify({providers:{localtest:{apiKey:'dummy',api:'openai-completions',baseUrl:`http://127.0.0.1:${server.address().port}/v1`,models:[{id:'test-model',name:'Test',contextWindow:64000,maxTokens:4096}]}}}));
 const extension = fileURLToPath(new URL('../extensions/research-loop.ts',import.meta.url));
 const proc=spawn('pi',['--mode','rpc','--provider','localtest','--model','test-model','-ne','-e',extension,'-nc','-ns','-np','-nt'],{cwd:root,env:{PATH:process.env.PATH,HOME:root,PI_CODING_AGENT_DIR:root,PI_SKIP_VERSION_CHECK:'1'}});
 t.after(()=>{ proc.kill(); server.close(); server.closeAllConnections(); rmSync(root,{recursive:true,force:true}); });
 proc.stderr.on('data',d=>t.diagnostic(String(d).slice(0,500)));
 const send = message=>proc.stdin.write(JSON.stringify({type:'prompt',message})+'\n');
 send('/research 3 check three examples');
 let settled=0;
 for await(const line of createInterface({input:proc.stdout,signal:t.signal})) {
  const event=JSON.parse(line);
  if(event.type==='extension_error' || event.success===false) assert.fail(JSON.stringify(event));
  if(event.type==='agent_settled') {
   settled++;
   if(settled===1){assert.equal(calls,3);send('ordinary message');}
   else {assert.equal(calls,4);return;}
  }
 }
 assert.fail('Pi exited before completion');
});
