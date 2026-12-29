import { expect } from 'chai';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { gunzipSync } from 'zlib';
import { OrderflowRecorder } from '../../src/cow/research/OrderflowRecorder';

describe('OrderflowRecorder raw auctions', () => {
  const auction = JSON.parse(fs.readFileSync('test/fixtures/auction-arbitrum.json', 'utf8'));
  const saved = { ...process.env }; let dir: string;
  const files = (d: string): string[] => fs.readdirSync(d, { withFileTypes: true }).flatMap(e => e.isDirectory() ? files(path.join(d, e.name)) : [path.join(d, e.name)]);
  const settle = async (r: any) => { let q; do { q = r.writeQueue; await q; } while (q !== r.writeQueue); };
  beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rec-')); process.env.ORDERFLOW_RESEARCH_ENABLED = 'true'; process.env.ORDERFLOW_RAW_ONLY = 'true'; });
  afterEach(() => { process.env = { ...saved }; fs.rmSync(dir, { recursive: true }); });

  it('round-trips the untouched auction', async () => {
    const r = new OrderflowRecorder(dir); r.recordAuction(auction, 'arbitrum-one', 'shadow', [], 12); await settle(r);
    const f = files(dir); expect(f.map(x => path.basename(x)).sort()).to.deep.equal(['auction.raw.json.gz', 'summary.json']);
    expect(JSON.parse(gunzipSync(fs.readFileSync(f.find(x => x.endsWith('.gz'))!)).toString()).auction).to.deep.equal(auction);
  });
  it('stops at the size limit', async () => {
    process.env.ORDERFLOW_MAX_MB = '0.001';
    const r = new OrderflowRecorder(dir);
    for (let i = 0; i < 10; i++) { r.recordAuction({ ...auction, id: String(i) }, 'arbitrum-one', 'shadow'); await settle(r); }
    const n = files(dir).filter(x => x.endsWith('.gz')).length; expect(n).to.be.greaterThan(0); expect(n).to.be.lessThan(10);
  });
  it('counts every file toward the limit when derived files are written too', async () => {
    process.env.ORDERFLOW_RAW_ONLY = 'false'; process.env.ORDERFLOW_MAX_MB = '0.02';
    const r: any = new OrderflowRecorder(dir), size = () => files(dir).reduce((a, f) => a + fs.statSync(f).size, 0);
    r.recordAuction({ ...auction, id: 'a' }, 'arbitrum-one', 'shadow', []); r.recordOutcome('a', 1, 'success', 'arbitrum-one', 'shadow'); await settle(r);
    expect(size()).to.be.greaterThan(0); expect(r.bytesUsed).to.equal(size());
    for (let i = 0; i < 40; i++) { r.recordAuction({ ...auction, id: String(i) }, 'arbitrum-one', 'shadow'); r.recordOutcome(String(i), 1, 'success', 'arbitrum-one', 'shadow'); await settle(r); }
    expect(r.full).to.equal(true); expect(size()).to.be.at.most(0.02 * 1048576);
  });
});
