import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { runAgent } from '../src/agent.js';
import { ChatGPTAccount } from '../src/chatgpt-account.js';
import { createTeam, createRoutes, leaderProfile, limits, inputBudget } from '../src/subagents.js';
import { createWorkspace, parseToolArguments } from '../src/workspace.js';
import { createUndo } from '../src/undo.js';
import { layout } from '../src/tui-layout.js';
import { agentKey, openAgents } from '../src/agents-page.js';
const answer = content => ({ role: 'assistant', content });
const tool = (id, name, args) => ({ id, type: 'function', function: { name, arguments: JSON.stringify(args) } });
const calls = (...c) => ({ role: 'assistant', tool_calls: c });
const protocol = (m, usage = { prompt_tokens: 4, completion_tokens: 1 }) => Response.json({ choices: [{ message: m }], usage });
const opts = { permissionMode: 'ask' };
const spawn = (team, a) => team.execute('agent_spawn', a, opts);
const wait = (team, id) => team.execute('agent_manage', { action: 'wait', id }, opts);
const config = { mode: 'api', provider: 'openai', baseUrl: 'http://localhost:9000/v1', model: 'leader' };
function setup(t, extra = {}) {
  const routes = createRoutes();
  const primary = routes.attach(config);
  const team = createTeam({ routes, primary, execute() { throw Error('Outil inattendu'); }, ...extra });
  t.after(() => team.close());
  return { team, routes, primary };
}
async function project(t) {
  const dir = await mkdtemp(path.join(tmpdir(), 'mica-agents-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test('leader OpenAI → compte ChatGPT et Claude en parallèle : vrais adaptateurs, aucun historique/secret croisé', async t => {
  const measured = [], requests = [];
  const { team, routes } = setup(t, { onUsage: (raw, meta) => measured.push([raw,meta]) });
  const account = new ChatGPTAccount({ oauth: { getAccessToken: () => 'account-fake' },
    request: async (url, opts) => {
      const body = JSON.parse(opts.body);
      assert.equal(url, 'https://api.openai.com/v1/responses');
      assert.equal(opts.headers.Authorization, 'Bearer account-fake');
      assert.equal(body.reasoning.effort, 'low'); assert.equal(body.store, false);
      assert.deepEqual(body.input, [{ role: 'user', content: 'vérifier A' }]);
      assert.doesNotMatch(opts.body, /confidentiel|vérifier B|api-fake|agent_spawn/);
      requests.push('chatgpt');
      return Response.json({ output: [{ type: 'message', content: [{ type: 'output_text', text: 'résultat A' }] }],
        usage: { input_tokens: 8, output_tokens: 2 } });
    } });
  routes.attach({ mode: 'account', client: account, model: 'gpt-6.2-astra', models: [{ id: 'gpt-6.2-astra', efforts: ['low'] }] });
  routes.attach({ mode: 'api', provider: 'claude', baseUrl: 'https://claude.example/v1', key: 'api-fake', model: 'claude-test' });
  assert.doesNotMatch(JSON.stringify(routes.catalog('', true)), /http|api-fake|account-fake/);
  const fetch = t.mock.method(globalThis, 'fetch', async (url, opts) => {
    assert.equal(url.href, 'https://claude.example/v1/messages'); assert.equal(opts.headers['x-api-key'], 'api-fake');
    const body = JSON.parse(opts.body);
    assert.deepEqual(body.messages, [{ role: 'user', content: 'vérifier B' }]);
    assert.doesNotMatch(opts.body, /confidentiel|vérifier A|account-fake|agent_spawn|run_command"/);
    requests.push('claude');
    return Response.json({ stop_reason: 'end_turn', content: [{ type: 'text', text: 'résultat B' }],
      usage: { input_tokens: 4, cache_read_input_tokens: 2, output_tokens: 1 } });
  });
  let n = 0;
  const result = await runAgent({ prompt: 'délègue', history: [{ role: 'user', content: 'confidentiel' }], profile: leaderProfile,
    execute: team.execute, beforeFinal: team.beforeFinal, complete: async messages => {
      if (++n === 1) return calls(tool('a','agent_spawn',{ task:'vérifier A', provider:'chatgpt', effort:'low' }),
        tool('b','agent_spawn',{ task:'vérifier B', provider:'claude' }));
      if (n === 2) return answer('réponse prématurée');
      assert.equal(messages.at(-1).role,'tool');
      assert.equal(messages.at(-2).tool_calls[0].id,messages.at(-1).tool_call_id);
      assert.match(messages.at(-1).content, /résultat A/); assert.match(messages.at(-1).content, /résultat B/);
      return answer('synthèse vérifiée');
    } });
  assert.equal(result,'synthèse vérifiée'); assert.equal(fetch.mock.callCount(),1);
  assert.deepEqual(requests.sort(),['chatgpt','claude']); assert.equal(measured.length,2);
  assert.deepEqual(team.rows().map(r => [r.state,r.usage.input,r.usage.output]),[['done',8,2],['done',6,1]]);
  assert.ok(team.rows().every(j => j.usage.calls === 1));
});

test('compte ChatGPT leader : une collecte automatique passe comme vrai résultat outil, jamais en rôle utilisateur', async t => {
  const routes=createRoutes(), parent=new AbortController();
  const childModel='gpt-6.2-sol'; let count=0;
  const account=new ChatGPTAccount({oauth:{getAccessToken:async()=>'faux'},request:async(_,{body})=>{
    const b=JSON.parse(body), text=value=>({type:'message',content:[{type:'output_text',text:value}]});
    if(b.model===childModel) return Response.json({output:[text('rapport enfant')]});
    const step=++count;
    if(step===1) return Response.json({output:[{type:'function_call',call_id:'call-1',name:'agent_spawn',arguments:JSON.stringify({task:'inspector',model:childModel})}]});
    if(step===2) return Response.json({output:[text('avant collecte')]});
    const [call,output]=b.input.slice(-2);
    assert.deepEqual([call.type,call.name,output.type],['function_call','agent_manage','function_call_output']);
    assert.equal(call.call_id,output.call_id); assert.match(output.output,/rapport enfant/);
    assert.ok(!b.input.some(m=>m.role==='user'&&m.content.includes('rapport enfant')));
    return Response.json({output:[text('compte ok')]});
  }});
  const primary=routes.attach({mode:'account',model:'gpt-6.2-astra',client:account,models:[{id:'gpt-6.2-astra'},{id:childModel}]});
  const team=createTeam({routes,primary,execute:()=>assert.fail(),signal:parent.signal});
  t.after(()=>team.close());
  assert.equal(await routes.resolve(primary).run({prompt:'délégation',profile:leaderProfile,execute:team.execute,
    beforeFinal:team.beforeFinal,signal:parent.signal}),'compte ok');
});

test('3 simultanés, 6 missions, pas de polling : arrêt en file, en vol et annulation du leader', async t => {
  const parent = new AbortController();
  const { team } = setup(t,{ signal: parent.signal });
  let current=0, peak=0;
  const gates = [];
  t.mock.method(globalThis, 'fetch', async (_, { signal }) => {
    current++; peak=Math.max(peak,current);
    try {
      await new Promise((resolve,reject) => { gates.push(resolve); signal.addEventListener('abort', () => reject(signal.reason), {once:true}); });
      return protocol(answer('ok'));
    } finally {current--;}
  });
  for (let i=0;i<6;i++) await spawn(team,{task:'t'+i});
  assert.equal(peak,3); assert.equal(team.rows().filter(j=>j.state==='queued').length,3);
  await assert.rejects(spawn(team,{task:'7'}),/6/);
  team.cancel('a4'); team.cancel('a1');
  assert.equal((await wait(team,'a1')).agents[0].state,'cancelled');
  assert.equal((await wait(team,'a4')).agents[0].state,'cancelled');
  gates[1]();
  assert.equal((await wait(team,'a2')).agents[0].state,'done');
  parent.abort(); await team.close();
  assert.equal(current,0); assert.equal(peak,3);
  assert.deepEqual(team.rows().map(j=>j.state),['cancelled','done','cancelled','cancelled','cancelled','cancelled']);
});

test('les enfants ne peuvent ni élargir une permission ni choisir une route arbitraire', async t => {
  const { team, routes } = setup(t,{ permissionMode:'full',plan:true });
  await assert.rejects(spawn(team,{task:'x',write_paths:['a']}),/interdite/);
  await assert.rejects(spawn(team,{task:'x',provider:'https://test.invalid'}),/non connecté/);
  await assert.rejects(spawn(team,{task:'x',model:'inconnu'}),/absent/);
  routes.attach({ ...config,provider:'claude',model:'second' });
  await assert.rejects(spawn(team,{task:'x',provider:'claude',effort:'max'}),/Effort/);
  for (const extra of [{ permissionMode:'full' },{ key:'fake' },{ write_paths:['f',2] }])
    assert.throws(() => parseToolArguments('agent_spawn',JSON.stringify({task:'x',...extra}),leaderProfile.extraTools));
  let i=0;
  t.mock.method(globalThis,'fetch',async (_, {body}) => {
    const {messages,tools}=JSON.parse(body);
    assert.deepEqual(tools.map(t=>t.function.name).sort(),['glob','read_directory','read_file','search_files']);
    if (++i===1) return protocol(calls(tool('1','agent_spawn',{task:'récursion'}), tool('2','write_file',{path:'a',content:'x'}),
      tool('3','run_command',{command:'ver'})));
    assert.ok(messages.filter(m=>m.role==='tool').every(m=>m.content.includes('indisponible')));
    return protocol(answer('lecture seule'));
  });
  const id=(await spawn(team,{task:'lecture'})).id;
  assert.equal((await wait(team,id)).agents[0].result,'lecture seule');
});

test('écritures réservées, validation sérialisée et undo unique du groupe avec le leader',async t=>{
  const dir=await project(t), undo=createUndo(dir,path.join(dir,'private','prefs.json'));
  let open=0,peak=0; const actors=[];
  const execute=await createWorkspace(dir,async details=>{
    actors.push(details.actor); open++; peak=Math.max(peak,open);
    await new Promise(resolve=>setTimeout(resolve,10)); open--;
    return details.path!=='denied.txt';
  });
  const changed=undo.begin();
  const {team}=setup(t,{execute,onChange:changed});
  t.mock.method(globalThis,'fetch',async (_,{body})=>{
    const {messages}=JSON.parse(body), task=messages[1].content;
    if(messages.length===2) return protocol(calls(tool('a','write_file',{path:task,content:'enfant'}),
      tool('b','write_file',{path:'unassigned.txt',content:'non'})));
    assert.match(messages.at(-1).content,/hors attribution/);
    return protocol(answer('fin'));
  });
  await spawn(team,{task:'a.txt',write_paths:['a.txt']});
  await assert.rejects(spawn(team,{task:'doublon',write_paths:['a.txt']}),/attribué/);
  await spawn(team,{task:'denied.txt',write_paths:['denied.txt']});
  await spawn(team,{task:'b.txt',write_paths:['b.txt']});
  await assert.rejects(team.execute('run_command',{command:'echo test'},opts),/indisponible/);
  await wait(team);
  await team.execute('edit_file',{path:'a.txt',old_string:'enfant',new_string:'leader'},{...opts,onChange:changed});
  assert.equal(await readFile(path.join(dir,'a.txt'),'utf8'),'leader');
  assert.equal(await readFile(path.join(dir,'b.txt'),'utf8'),'enfant');
  for(const name of ['unassigned.txt','denied.txt']) await assert.rejects(readFile(path.join(dir,name)),{code:'ENOENT'});
  assert.equal(peak,1); assert.ok(actors.includes('a1') && actors.includes('a3'));
  assert.match(await undo.restore(execute), /2 fichier/);
  for(const name of ['a.txt','b.txt']) await assert.rejects(readFile(path.join(dir,name)),{code:'ENOENT'});
});

test('budget du contexte, tours, rapport tronqué, échec sans repli vers une autre route',async t=>{
  const {team}=setup(t,{execute:async()=>({content:'X'.repeat(limits.fallbackInputTokens * 4)})});
  let loop=0, reads=0;
  t.mock.method(globalThis,'fetch',async (_,{body})=>{
    const task=JSON.parse(body).messages[1].content;
    if(task==='long') return protocol(answer('x'.repeat(8000)));
    if(task==='contexte') {reads++; return protocol(calls(tool('1','read_file',{path:'big.txt'})));}
    if(task==='tours') {loop++; return protocol(calls(tool('2','write_file',{path:'x',content:''})));}
    return new Response('',{status:429});
  });
  for(const task of ['long','contexte','tours','panne']) await spawn(team,{task});
  const rows=(await wait(team)).agents;
  assert.equal(rows[0].result.length<=4000,true); assert.match(rows[0].result,/tronqué/);
  assert.equal(reads,1); assert.match(rows[1].result,/Budget de contexte/);
  assert.equal(loop,3); assert.equal(rows[2].state,'partial'); assert.match(rows[2].result,/boucle d’outils/);
  assert.equal(rows[3].state,'failed'); assert.match(rows[3].result,/429/);
});


test('Astra : trois enfants terminent après un appel outil sans texte, même avec une grosse reprise chiffrée', async t => {
  // Shape and capacity of the installed GPT-6.2 Astra catalogue. Never read a real account
  // or make a provider request in this test. Only the HTTP transport and OAuth are stubbed.
  const slug = 'gpt-6.2-astra', large = 'A'.repeat(148000), initial = [], continued = [];
  const client = new ChatGPTAccount({ oauth: { getAccessToken: async () => 'offline-test' }, request: async (_, { body }) => {
    if (!body) return Response.json({ models: [{ slug, display_name: 'GPT-6.2 Astra', visibility: 'list',
      context_window: 272000, supported_reasoning_levels: [{ effort: 'high' }] }] });
    const data = JSON.parse(body);
    if (data.input.length === 1) {
      initial.push(Buffer.byteLength(body));
      assert.equal(data.reasoning.effort, 'high');
      assert.deepEqual(data.tools.map(t => t.name).sort(), ['glob','read_directory','read_file','search_files']);
      return Response.json({ output: [{ type: 'reasoning', encrypted_content: large }, {
        type: 'function_call', call_id: 'read-1', name: 'read_file', arguments: '{"path":"README.md"}' }],
        usage: { input_tokens: 1100, output_tokens: 2100, output_tokens_details: { reasoning_tokens: 2048 } } });
    }
    assert.equal(data.input.find(i => i.type === 'reasoning').encrypted_content, large);
    assert.ok(data.input.some(i => i.type === 'function_call_output' && i.output.includes('OK')));
    continued.push(Buffer.byteLength(body));
    return Response.json({ output: [{ type: 'message', content: [{ type: 'output_text', text: 'rapport fini' }] }] });
  } });
  const signal = new AbortController().signal, routes = createRoutes();
  const primary = routes.attach({ mode: 'account', client, model: slug, effort: 'high', models: await client.listModels(signal) });
  const team = createTeam({ primary, routes, signal, execute: async () => ({content: 'OK'}) });
  t.after(() => team.close());
  for (const task of ['Lis A','Lis B','Lis C']) await spawn(team, {task});
  assert.deepEqual((await wait(team)).agents.map(j => [j.state,j.result]), Array(3).fill(['done','rapport fini']));
  assert.equal(initial.length, 3); assert.ok(initial.every(b => b < 96*1024));
  assert.equal(continued.length, 3); assert.ok(continued.every(b => b > 96*1024));
});

test('budget : modèle sélectionné, repli local et petite fenêtre réellement saturée avant envoi', async t => {
  const { team, routes } = setup(t);
  const primary = routes.attach({ ...config, models: [{id: 'leader',contextWindow:272000},{id:'small',contextWindow:256}] });
  assert.equal(routes.resolve(primary).inputTokens, limits.maxInputTokens);
  assert.equal(routes.resolve(primary,'small').inputTokens, inputBudget(256));
  assert.ok(inputBudget(256) < 256);
  for (const n of [undefined,0,-1,'8192',Infinity]) assert.equal(inputBudget(n), limits.fallbackInputTokens);
  const http = t.mock.method(globalThis, 'fetch', () => assert.fail('Budget local : aucun POST attendu'));
  const child = await spawn(team,{task:'Lis A',model:'small'});
  const [row] = (await wait(team,child.id)).agents;
  assert.equal(row.state,'failed'); assert.match(row.result,/tour 1.*tokens d’entrée/); assert.equal(http.mock.callCount(),0);
});

test('la limite HTTP protège toujours les reprises trop lourdes sans les appeler des tokens', async () => {
  let n = 0;
  const client = new ChatGPTAccount({ oauth: { getAccessToken: async () => 'offline-test' },
    request: async () => { n++; return Response.json({output:[{type:'reasoning',encrypted_content:'Q'.repeat(10000)},
      {type:'function_call',name:'read_file',call_id:'1',arguments:'{"path":"one.js"}'}]}); } });
  await assert.rejects(client.run({model:'gpt-6.2-astra', prompt:'Lis A', signal:new AbortController().signal,
    maxWireBytes: 9000, execute:async()=>({content:'OK'})}), /transport/);
  assert.equal(n,1);
});

test('page agents : TUI sûre, détails défilants, état réel et confirmation individuelle',async t=>{
  const {team,routes,primary}=setup(t);
  const pending=Promise.withResolvers();
  t.mock.method(globalThis,'fetch',async()=>{await pending.promise; return protocol(answer('rapport détaillé'));});
  const {id}=await spawn(team,{task:'mission \x1b[2J'});
  const p=openAgents(), view=()=>({rows:team.rows(),providers:routes.catalog(),busy:true,enabled:true,primary});
  const key=name=>agentKey(p,name,{name},view());
  const frame=(w,h)=>layout(w,h,{ agentsPage:p, agentsView:view() });
  assert.match(frame(80,24).rows.join('\n'),/en cours/); assert.doesNotMatch(frame(80,24).rows.join('\n'),/\x1b/);
  key('x'); assert.match(frame(80,24).rows.join('\n'),/Arrêter a1/); key('n'); key('x'); assert.deepEqual(key('o'),{cancel:id});
  pending.resolve(); await wait(team,id); key('return');
  assert.match(frame(80,24).rows.join('\n'),/rapport détaillé/); assert.match(frame(80,24).rows.join('\n'),/5 tokens/);
  for(const [w,h] of [[8,4],[25,8],[40,14]]) assert.equal(frame(w,h).rows.length,h);
  key('escape'); key('tab'); assert.match(frame(80,24).rows.join('\n'),/openai \[leader\]/);
  assert.equal(key('a'),undefined); assert.equal(key('q'),'close');
});

test('vrai point d’entrée CLI lancé sans TTY : délégation, attente, synthèse et --no-agents sans réseau',()=>{
  const mock = `globalThis.fetch=async(_,opts)=>{
    const b=JSON.parse(opts.body), sys=b.messages[0].content;
    const c=(id,name,args)=>({type:'function',id,function:{name,arguments:JSON.stringify(args)}});
    const result=sys.includes('Sous-agent isolé.')?{content:'rapport-local'}:!b.tools.some(t=>t.function.name==='agent_spawn')?{content:'sans-agents'}:
      b.messages.length===2?{tool_calls:[c('s','agent_spawn',{task:'lecture'})]}:
      b.messages.length===4?{tool_calls:[c('w','agent_manage',{action:'wait'})]}:
      {content:b.messages.at(-1).content.includes('rapport-local')?'résultat-CLI':'incomplet'};
    return Response.json({choices:[{message:{role:'assistant',...result}}]});
  }`;
  for(const [flags,out] of [[[],'résultat-CLI'],[['--no-agents'],'sans-agents']]) {
    const proc=spawnSync(process.execPath,['--import','data:text/javascript,'+encodeURIComponent(mock),'src/cli.js',
      '--base-url','http://localhost:12345/v1','--model','test',...flags,'demande'],{encoding:'utf8',timeout:4500});
    assert.equal(proc.status,0,proc.stderr); assert.equal(proc.stdout.trim(),out);
  }
  const proc=spawnSync(process.execPath,['src/cli.js','/agents'],{encoding:'utf8',timeout:3500});
  assert.equal(proc.status,0); assert.match(proc.stdout,/session interactive/); assert.doesNotMatch(proc.stdout,/\x1b/);
});
