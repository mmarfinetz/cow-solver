import { expect } from 'chai';
import { AddressInfo } from 'net';
import { ethers } from 'ethers';
import { CoWSolverServer } from '../../src/cow/server';
import { orderflowRecorder } from '../../src/cow/research';

describe('Solver server access', () => {
  const saved = { NODE_ENV: process.env.NODE_ENV, COW_PROTOCOL_IPS: process.env.COW_PROTOCOL_IPS }, driver = '18.197.185.143';
  const recordOutcome = orderflowRecorder.recordOutcome; let server: any, url: string, seen: any[];
  const post = (path: string, ip: string, body: any) => fetch(url + path, { method: 'POST', headers: { 'content-type': 'application/json', 'x-forwarded-for': ip }, body: JSON.stringify(body) }).then(r => r.status);
  before(done => {
    process.env.NODE_ENV = 'production'; delete process.env.COW_PROTOCOL_IPS;
    (orderflowRecorder as any).recordOutcome = (...a: any[]) => { seen.push(a); };
    server = new CoWSolverServer(new Map(), new Map(), ethers.constants.AddressZero, 0);
    server.httpServer.listen(0, '127.0.0.1', () => { url = `http://127.0.0.1:${(server.httpServer.address() as AddressInfo).port}`; done(); });
  });
  beforeEach(() => { seen = []; });
  after(done => {
    (orderflowRecorder as any).recordOutcome = recordOutcome;
    for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
    server.wsServer.stop?.(); server.httpServer.close(() => done()); server.httpServer.closeAllConnections?.();
  });

  it('turns away every POST from an address that is not on the list, however the path is written', async () => {
    for (const path of ['/notify', '/notify/', '/NOTIFY', '/shadow/arbitrum-one/notify', '/other/arbitrum-one/notify', '/shadow/..%2f..%2foutside/notify', '/solve/', '/shadow/arbitrum-one/solve/'])
      expect(await post(path, '203.0.113.9', { auctionId: '1', kind: 'success' }), path).to.equal(403);
    expect(seen).to.deep.equal([]);
  });
  it('records a real outcome, and ignores one that could name a file elsewhere or fill the disk', async () => {
    expect(await post('/shadow/arbitrum-one/notify', driver, { auctionId: 123, solutionId: 4, kind: 'success' })).to.equal(200); expect(seen.length).to.equal(1); expect(seen[0][0]).to.equal('123');
    await post('/shadow/arbitrum-one/notify', driver, { auctionId: '../../../../../outside', kind: 'success' });
    await post('/shadow/arbitrum-one/notify', driver, { auctionId: '5', kind: 'x'.repeat(400_000) });
    await post('/shadow/..%2f..%2foutside/notify', driver, { auctionId: '5', kind: 'success' });
    expect(seen.length).to.equal(1);
  });
});
