import {afterEach,describe,it,expect,vi} from 'vitest';
const MAIN='000000000019d6689c085ae165831e934ff763ae46a2a6c172b3f1b60a8ce26f',TEST='00000000da84f2bafbbc53dee25a72ae507ff4914b867c565be350b0da8bf043';
afterEach(()=>{vi.restoreAllMocks();vi.resetModules();vi.doUnmock('../src/lib/network');});
async function load(network:'mainnet'){vi.resetModules();vi.doMock('../src/lib/network',async()=>{const btc=await import('@scure/btc-signer');return{NETWORK_ID:network,BITCOIN_NETWORK:network==='mainnet'?btc.NETWORK:btc.TEST_NETWORK,NETWORK_CONFIG:{chainUrls:['https://example.invalid'],minerUrl:'https://example.invalid',genesisHash:network==='mainnet'?MAIN:TEST}}});return import('../server/chain');}
// TEST, the testnet4 genesis, stands in for a provider serving another chain.
describe.each(['mainnet'] as const)('%s configured chain identity',network=>{
 it('checks exact genesis, reuses a passed check for ten minutes, then checks again',async()=>{
  const{Esplora}=await load(network);
  const now=vi.spyOn(Date,'now').mockReturnValue(1_000_000);
  const request=vi.fn().mockResolvedValueOnce(new Response(' '+MAIN+'\n')).mockImplementation(async()=>new Response(TEST)),c=new Esplora('https://example.invalid',request);
  await expect(c.assertNetwork()).resolves.toBeUndefined();
  now.mockReturnValue(1_000_000+10*60_000-1);
  await expect(c.assertNetwork()).resolves.toBeUndefined();
  expect(request).toHaveBeenCalledTimes(1);
  now.mockReturnValue(1_000_000+10*60_000);
  // A refused check is never reused.
  await expect(c.assertNetwork()).rejects.toThrow('not Bitcoin '+network);
  await expect(c.assertNetwork()).rejects.toThrow('not Bitcoin '+network);
  expect(request.mock.calls.map(x=>String(x[0]))).toEqual(Array(3).fill('https://example.invalid/block-height/0'));
 });
 for(const op of ['raw','status','unspent','paymentUtxos'] as const)it('wrong genesis prevents '+op+' data lookup',async()=>{const{Esplora}=await load(network),request=vi.fn().mockResolvedValue(new Response(network==='mainnet'?TEST:MAIN)),c=new Esplora('https://example.invalid',request);const p={txid:'11'.repeat(32),vout:0,value:'1000'};const result=op==='unspent'?c.unspent(p,'51'):op==='paymentUtxos'?c.paymentUtxos('not reached'):c[op](p.txid);await expect(result).rejects.toThrow('not Bitcoin '+network);expect(request).toHaveBeenCalledTimes(1);expect(new URL(String(request.mock.calls[0][0])).pathname).toBe('/block-height/0');});
 it('HTTP and transport failures fail closed without a status lookup',async()=>{const{Esplora}=await load(network);for(const request of [vi.fn().mockResolvedValue(new Response('unavailable',{status:503})),vi.fn().mockRejectedValue(new TypeError('transport'))]){const c=new Esplora('https://example.invalid',request);await expect(c.status('11'.repeat(32))).rejects.toThrow();expect(request).toHaveBeenCalledTimes(1);}});
 it('correct genesis permits subsequent unconfirmed status read in order',async()=>{const{Esplora}=await load(network),request=vi.fn().mockResolvedValueOnce(new Response(network==='mainnet'?MAIN:TEST)).mockResolvedValueOnce(Response.json({confirmed:false})),c=new Esplora('https://example.invalid',request);await expect(c.status('11'.repeat(32))).resolves.toEqual({confirmed:false,confirmations:0});expect(request.mock.calls.map(x=>new URL(String(x[0])).pathname)).toEqual(['/block-height/0','/tx/'+ '11'.repeat(32)+'/status']);});
});
describe('chain providers',()=>{
 const load=async()=>{vi.resetModules();vi.doUnmock('../src/lib/network');return(await import('../server/network')).chainBases};
 afterEach(()=>vi.unstubAllEnvs());
 it('are two public APIs by default, and only ESPLORA_URL when it is set',async()=>{
  vi.stubEnv('ESPLORA_URL','');expect(await load()).toEqual(['https://blockstream.info/api','https://mempool.space/api']);
  vi.stubEnv('ESPLORA_URL','https://own.invalid');expect(await load()).toEqual(['https://own.invalid']);
 });
});
