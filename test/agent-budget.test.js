import assert from 'node:assert/strict';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { AgentLimitError, defaultMaxSteps, maxAgentSteps, runAgent } from '../src/agent.js';
import { ChatGPTAccount } from '../src/chatgpt-account.js';
import { createRoutes, createTeam, leaderProfile, limits } from '../src/subagents.js';

const answer = content => ({role:'assistant',content});
const call = (id,name,args) => ({role:'assistant',tool_calls:[{id,type:'function',function:{name,arguments:JSON.stringify(args)}}]});

test('leader + GPT-6.2 Astra : 13 appels leader et 11 enfant aboutissent, sans supplément pour une réponse courte', async t => {
  const routes=createRoutes(), reads={leader:0,child:0}, posts={leader:0,child:0};
  const text = s=>({type:'message',role:'assistant',content:[{type:'output_text',text:s}]});
  const tool=(i,name,args)=>({type:'function_call',call_id:'c'+i,name,arguments:JSON.stringify(args)});
  const account=new ChatGPTAccount({oauth:{getAccessToken:async()=>'TEST'},request:async(_,opts)=>{
    const b=JSON.parse(opts.body);
    const count=b.input.filter(i=>i.type==='function_call_output').length;
    if(b.instructions.includes('Sous-agent isolé.')) {
      posts.child++;
      return Response.json({output:count<10?[tool(count,'read_file',{path:'src/f'+count+'.js'})]:[text('Rapport enfant')]});
    }
    posts.leader++;
    if(count===0) return Response.json({output:[tool(0,'agent_spawn',{task:'audit des neuf modules'})]});
    if(count===1) return Response.json({output:[tool(1,'agent_manage',{action:'wait'})]});
    assert.ok(b.input.some(i=>i.type==='function_call_output' && i.output.includes('Rapport enfant')));
    return Response.json({output:count<12?[tool(count,'read_file',{path:'src/leader'+count+'.js'})]:[text('Audit terminé')]});
  }});
  const primary=routes.attach({mode:'account',model:'gpt-6.2-astra',client:account,models:[{id:'gpt-6.2-astra',contextWindow:272000}]});
  const team=createTeam({primary,routes,execute:async(name,args)=>{
    const who=args.path.includes('leader')?'leader':'child'; reads[who]++; return {content:'const value = '+reads[who]+';'};
  }});
  t.after(()=>team.close());
  assert.equal(await routes.resolve(primary).run({prompt:'Audit complet',profile:leaderProfile,execute:team.execute,beforeFinal:team.beforeFinal}),'Audit terminé');
  assert.deepEqual(posts,{leader:13,child:11}); assert.deepEqual(reads,{leader:10,child:10});
  assert.equal(team.rows()[0].state,'done'); assert.ok(defaultMaxSteps>13 && limits.steps>11);
  let simple=0;
  assert.equal(await runAgent({prompt:'Bonjour',execute:()=>assert.fail(),complete:()=>{simple++;return answer('Salut');}}),'Salut');
  assert.equal(simple,1);
});

test('budget final configurable : collecte enfant, jamais de nouvel outil, garde le vrai point d’étape et les écritures', async t => {
  const routes=createRoutes(), executed=[];
  const primary=routes.attach({mode:'api', provider:'openai',model:'leader',baseUrl:'http://localhost:666/v1'});
  t.mock.method(globalThis,'fetch',async()=>Response.json({choices:[{message:answer('Rapport vérifié enfant')}]}));
  const team=createTeam({routes,primary,maxSteps:3,execute:async(name,args)=>{executed.push([name,args.path]);return {written:true};}});
  t.after(()=>team.close());
  let n=0;
  await assert.rejects(runAgent({prompt:'Travaille',maxSteps:3,profile:leaderProfile,execute:team.execute,beforeFinal:team.beforeFinal,
    complete:async(messages,{availableTools})=>{
      n++; if(n===1)return call('spawn','agent_spawn',{task:'Revue'});
      if(n===2)return call('write','write_file',{path:'une.txt',content:'écrit'});
      assert.equal(availableTools.length,0); assert.match(messages[0].content,/Dernier appel autorisé/);
      assert.match(messages.at(-1).content,/Rapport vérifié enfant/);
      return answer('Étape 1 achevée, prochaine étape validation.');
    }}), e=>e instanceof AgentLimitError && /Étape 1 achevée/.test(e.checkpoint) && /write_file une.txt : écrit/.test(e.checkpoint));
  assert.equal(n,3); assert.deepEqual(executed,[['write_file','une.txt']]);
});

test('détection de stagnation : ne rejoue jamais une action déjà traitée avec le même ID ; clôture sans retry', async () => {
  let n=0,writes=0;
  await assert.rejects(runAgent({prompt:'Modifie A',execute:async()=>{writes++;return {written:true};},
    complete:async(_, {availableTools})=>{n++;return availableTools.length
      ? call('same','write_file',{path:'a.txt',content:'x'}) : call('ignore','write_file',{path:'b.txt',content:'non'});}
  }),e=>e instanceof AgentLimitError && /boucle d’outils/.test(e.checkpoint) && /write_file a.txt : écrit/.test(e.checkpoint));
  assert.equal(writes,1); assert.equal(n,3);
});

test('vrai CLI : 15 lectures paginées, défaut de 64 tours, limite basse respectée et invalides refusés',()=>{
  const mock=`let n=0; globalThis.fetch=async(_,opts)=>{const b=JSON.parse(opts.body); n++; const content='lecture '+n;
    if(n===16)return Response.json({choices:[{message:{role:'assistant',content:'rapport-CLI-15'}}]});
    if(!b.tools?.length)return Response.json({choices:[{message:{role:'assistant',content:'Synthèse limitée'}}]});
    return Response.json({choices:[{message:{role:'assistant',tool_calls:[{type:'function',id:'r'+n,function:{name:'read_file',arguments:JSON.stringify({path:'README.md',start_line:n,end_line:n})}}]}}]});};`;
  const run=flags=>spawnSync(process.execPath,['--import','data:text/javascript,'+encodeURIComponent(mock),'src/cli.js','--base-url','http://localhost:666/v1','--model','test','--no-agents',...flags,'Lis README'],{encoding:'utf8',timeout:4500});
  const good=run([]); assert.equal(good.status,0,good.stderr); assert.equal(good.stdout.trim(),'rapport-CLI-15');
  const limited=run(['--max-steps','3']); assert.equal(limited.status,1); assert.match(limited.stdout,/Synthèse limitée/); assert.match(limited.stdout,/2 appels traités/);
  const invalid=run(['--max-steps',String(maxAgentSteps+1)]); assert.equal(invalid.status,1); assert.match(invalid.stderr,/--max-steps/);
});
