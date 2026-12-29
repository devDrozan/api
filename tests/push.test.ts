import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { buildServer } from '../src/server.js';
import { AdminError, type AdminStore } from '../src/admin.js';
import { createPushProcessor, hashPushSecret, type PushStore } from '../src/push.js';
import { createExpoTransport } from '../src/push-transport.js';
const project = '00000000-0000-4000-8000-000000000001';
const registration={installationId:project,secret:'c'.repeat(64),token:'ExpoPushToken[testdevice0123456789]',locale:'my',platform:'android',projectId:project};
const payload={title:{en:'News',my:'အသိပေးချက်'},body:{en:'Open Notices',my:'အသိပေးချက်များကို ဖွင့်ပါ'},route:'/notices' as const};
const store:PushStore={register:vi.fn(),revoke:vi.fn(),overview:vi.fn(async()=>({recipients:1,campaigns:[]})),create:vi.fn(),queue:vi.fn(),claim:vi.fn(async()=>[]),record:vi.fn(),dueReceipts:vi.fn(async()=>[]),cleanup:vi.fn()};
const admin={authorize:vi.fn(async(token:string)=>{if(token!=='admin')throw new AdminError(403,'ADMIN_REQUIRED');return project;})} as unknown as AdminStore;
beforeEach(()=>{vi.stubEnv('ADMIN_ENABLED','true');vi.stubEnv('PUSH_ENABLED','true');vi.stubEnv('PUSH_DELIVERY_ENABLED','false');vi.stubEnv('PUSH_PROJECT_ID',project);});
afterEach(()=>{vi.unstubAllEnvs();vi.clearAllMocks();});
it('requires admin membership for every operator action and keeps registration independent',async()=>{
 const app=await buildServer({admin,push:{store,worker:false}});
 try{
  for(const [method,url,body] of [['GET','/v1/admin/push',undefined],['POST','/v1/admin/push/campaigns',{id:project,payload,audience:'all'}],['POST',`/v1/admin/push/campaigns/${project}/send`,{}],['POST','/v1/admin/push/process',{}]] as const){
   expect((await app.inject({method,url,payload:body})).statusCode).toBe(401);
   expect((await app.inject({method,url,payload:body,headers:{authorization:'Bearer ordinary'}})).statusCode).toBe(403);
  }
  const response=await app.inject({method:'POST',url:'/v1/push/installations/register',payload:registration});expect(response.statusCode).toBe(200);
  expect(store.register).toHaveBeenCalledWith(registration,hashPushSecret(registration.secret));
  expect(response.body).not.toContain(registration.secret);expect(response.headers['cache-control']).toBe('no-store');
  const send=await app.inject({method:'POST',url:`/v1/admin/push/campaigns/${project}/send`,headers:{authorization:'Bearer admin'},payload:{}});expect(send.statusCode).toBe(503);expect(store.queue).not.toHaveBeenCalled();
 }finally{await app.close();}
});
it('rejects invalid targets, payloads, project IDs and unknown fields before mutation',async()=>{
 const app=await buildServer({admin,push:{store,worker:false}});
 try{
  for(const body of [{...registration,projectId:'00000000-0000-4000-8000-000000000002'},{...registration,extra:'bad'},{...registration,token:'https://attacker.example'},{...registration,secret:'short'}])expect((await app.inject({method:'POST',url:'/v1/push/installations/register',payload:body})).statusCode).toBe(400);
  for(const body of [{id:project,payload:{...payload,route:'https://attacker.example'},audience:'all'},{id:project,payload:{...payload,title:{en:' ',my:' ' }},audience:'all'},{id:project,payload,audience:'test'},{id:project,payload,audience:'all',testInstallationId:project}])expect((await app.inject({method:'POST',url:'/v1/admin/push/campaigns',headers:{authorization:'Bearer admin'},payload:body})).statusCode).toBe(400);
  expect(store.register).not.toHaveBeenCalled();expect(store.create).not.toHaveBeenCalled();
 }finally{await app.close();}
});
it('defaults off while still permitting credential-bound revocation',async()=>{
 vi.stubEnv('PUSH_ENABLED','false');const app=await buildServer({admin,push:{store,worker:false}});
 try{
  expect((await app.inject({method:'POST',url:'/v1/push/installations/register',payload:registration})).statusCode).toBe(503);
  expect((await app.inject({method:'POST',url:'/v1/push/installations/revoke',payload:{installationId:project,secret:registration.secret}})).statusCode).toBe(200);
  expect((await app.inject({url:'/v1/admin/push',headers:{authorization:'Bearer admin'}})).json()).toMatchObject({enabled:false,deliveryEnabled:false});
 }finally{await app.close();}
});
it('uses bounded fixed provider requests, per-device language, safe errors and no ambiguous retries',async()=>{
 const fetcher=vi.fn<typeof fetch>().mockResolvedValueOnce(new Response(JSON.stringify({data:[{status:'ok',id:'ticket-1'}]}),{headers:{'Content-Type':'application/json'}})).mockRejectedValueOnce(new Error('secret provider details'));
 const transport=createExpoTransport({accessToken:'test-only',fetcher})!;
 const batch=[{id:1,token:registration.token,locale:'my' as const,campaignId:project,payload}];
 expect(await transport.send(batch)).toEqual([{status:'ticket',ticketId:'ticket-1'}]);
 expect(fetcher.mock.calls[0]?.[0]).toBe('https://exp.host/--/api/v2/push/send');
 const wire=JSON.parse(fetcher.mock.calls[0]![1]!.body as string);expect(wire[0].title).toBe(payload.title.my);expect(wire[0].data).toEqual({route:'/notices',campaignId:project});
 expect(await transport.send(batch)).toEqual([{status:'unknown',error:'PROVIDER_UNCERTAIN'}]);expect(fetcher).toHaveBeenCalledTimes(2);
 expect(createExpoTransport({accessToken:''})).toBeUndefined();
});
it('persists ticket and receipt results and never runs overlapping processor calls',async()=>{
 vi.mocked(store.claim).mockResolvedValueOnce([{id:1,token:registration.token,locale:'en',campaignId:project,payload}]);
 vi.mocked(store.dueReceipts).mockResolvedValueOnce([{id:2,ticketId:'receipt-2'}]);
 const transport={send:vi.fn(async()=>[{status:'ticket' as const,ticketId:'receipt-1'}]),receipts:vi.fn(async()=>({'receipt-2':{status:'error' as const,error:'DeviceNotRegistered'}}))};
 const process=createPushProcessor(store,transport);await Promise.all([process(),process()]);
 expect(store.claim).toHaveBeenCalledTimes(1);expect(store.record).toHaveBeenCalledWith(1,{status:'ticket',ticketId:'receipt-1'});expect(store.record).toHaveBeenCalledWith(2,{status:'error',error:'DeviceNotRegistered'});
});
