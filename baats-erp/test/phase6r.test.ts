import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { type Ctx } from '../src/core/db.ts';
import * as setup from '../src/fin/setup.ts';
import * as einv from '../src/fin/einvoice.ts';
import * as filing from '../src/fin/filing.ts';
import { FBR_STANDIN, filingStandinFetch, HMRC_STANDIN, IRP_STANDIN, irpStandinPublicKey } from '../src/fin/filing_standin.ts';
import * as org from '../src/org/service.ts';
import { createTestDb, seedOrg, type Seed, type TestDb } from './helpers.ts';

/**
 * Phase 6r: trying each tax authority connection before live use. HMRC test
 * businesses (Create Test User API) and the fraud prevention header check; the
 * FBR token and a validated sample invoice; an IRP sign-in and GSTIN lookup.
 * The sandbox tests send to the real sandbox addresses through a fetch that
 * hands them to the stand-ins, so the addresses and paths are checked too.
 */

let t: TestDb;
let s: Seed;
let admin: Ctx;
let uk: string, ind: string, pak: string;
const SECRET = randomBytes(32);
const opts: filing.FilingOptions = { secretKey: SECRET, allowStandin: true, vendorVersion: '0.28.0' };
const browser: filing.ClientInfo = { ip: '127.0.0.1', port: 51000, deviceId: 'beec798b-b366-47fa-b1f8-92cede14a1ce', timezone: 'UTC+04:00' };
const tx = <T>(ctx: Ctx, fn: (tx: any) => Promise<T>) => t.db.withTenant(ctx, fn);
const unit = (code: string, name: string, countryCode: string, currencyCode: string) =>
  tx(admin, async (q) => (await org.createUnit(q, admin, { typeCode: 'company', parentId: s.units.root, code, name, countryCode, currencyCode })).id as string);

/** The real sandbox addresses, answered by the stand-ins; every URL asked for is kept. */
const seen: string[] = [];
const SANDBOX: Record<string, string> = { 'https://test-api.service.hmrc.gov.uk': HMRC_STANDIN, 'https://gw.fbr.gov.pk': FBR_STANDIN, 'https://einv-apisandbox.nic.in': IRP_STANDIN };
const standin = filingStandinFetch(fetch);
const sandboxFetch = (async (input: any, init?: RequestInit) => {
  const u = new URL(typeof input === 'string' ? input : input.url);
  seen.push(`${init?.method ?? 'GET'} ${u.origin}${u.pathname}`);
  const to = SANDBOX[u.origin];
  if (!to) throw new Error(`unexpected address ${u.origin}`);
  return standin(to + u.pathname + u.search, init);
}) as typeof fetch;
const sb: filing.FilingOptions = { secretKey: SECRET, fetchImpl: sandboxFetch, vendorVersion: '0.28.0' };

before(async () => {
  t = await createTestDb();
  s = await seedOrg(t.db);
  admin = s.adminCtx;
  uk = await unit('T6R1', 'Test UK', 'GB', 'GBP');
  ind = await unit('T6R2', 'Test India', 'IN', 'INR');
  pak = await unit('T6R3', 'Test Pakistan', 'PK', 'PKR');
  await tx(admin, (q) => setup.setupCompany(q, admin, { unitId: uk, legalName: 'Test UK Ltd', taxRegistrationNo: 'GB123456789', openFrom: '2026-01-01' }));
  await tx(admin, (q) => setup.setupCompany(q, admin, { unitId: ind, legalName: 'Test India Pvt Ltd', taxRegistrationNo: '27AAPFU0939F1ZV', openFrom: '2026-04-01' }));
  await tx(admin, (q) => setup.setupCompany(q, admin, { unitId: pak, legalName: 'Test Pakistan (Pvt) Ltd', taxRegistrationNo: '1234567-8', openFrom: '2026-07-01' }));
  await tx(admin, (q) => einv.updateCompanyDetails(q, admin, pak, { province: 'Sindh', street: 'I.I. Chundrigar Road', city: 'Karachi' }));
});
after(async () => { await t.drop(); });

describe('HMRC: test businesses and connection checks', () => {
  it('creates a test business in the stand-in and refuses it for the live service', async () => {
    const b = await tx(admin, (q) => filing.hmrcCreateTestBusiness(q, admin, opts, uk, { environment: 'standin' }));
    assert.match(b.vrn, /^\d{9}$/);
    assert.ok(b.userId && b.password);
    await assert.rejects(tx(admin, (q) => filing.hmrcCreateTestBusiness(q, admin, opts, uk, { environment: 'production' as any })), /test service/);
    await assert.rejects(tx(admin, (q) => filing.hmrcCreateTestBusiness(q, admin, sb, uk, { environment: 'sandbox' })), /client ID and secret/);
  });

  it('asks HMRC\'s sandbox for a test business at the real address', async () => {
    seen.length = 0;
    const b = await tx(admin, (q) => filing.hmrcCreateTestBusiness(q, admin, sb, uk, { environment: 'sandbox', clientId: 'my-app', clientSecret: 'shh' }));
    assert.match(b.vrn, /^\d{9}$/);
    assert.deepEqual(seen, ['POST https://test-api.service.hmrc.gov.uk/oauth/token', 'POST https://test-api.service.hmrc.gov.uk/create-test-user/organisations']);
  });

  it('tests a sandbox connection before and after sign-in', async () => {
    const c = await tx(admin, (q) => filing.createConnection(q, admin, sb, uk, { authority: 'hmrc', environment: 'sandbox', identifier: '123456789', clientId: 'my-app', clientSecret: 'shh' }));
    seen.length = 0;
    let r = await tx(admin, (q) => filing.testConnection(q, admin, sb, c.id, browser));
    assert.deepEqual(r.checks.map((x: any) => [x.name, x.ok]), [['Application client ID and secret', true], ['Fraud prevention headers', true], ['VAT obligations', false]]);
    assert.equal(r.ok, false);
    assert.ok(seen.includes('GET https://test-api.service.hmrc.gov.uk/test/fraud-prevention-headers/validate'));
    // Sign in through the stand-in's page, as HMRC's own would.
    const a = await tx(admin, (q) => filing.authorizeHmrc(q, admin, sb, c.id, 'http://localhost:3000/console/'));
    const page = await sandboxFetch(a.url.replace('https://test-www.tax.service.gov.uk', 'https://test-api.service.hmrc.gov.uk'), { redirect: 'manual' });
    const code = new URL(page.headers.get('location')!).searchParams.get('code')!;
    await tx(admin, (q) => filing.finishHmrc(q, admin, sb, c.id, { code, state: a.state, redirectUri: 'http://localhost:3000/console/' }));
    r = await tx(admin, (q) => filing.testConnection(q, admin, sb, c.id, browser));
    assert.equal(r.ok, true, JSON.stringify(r.checks));
    assert.match(r.checks[2].detail, /obligation/);
    await tx(admin, (q) => filing.retireConnection(q, admin, c.id));
  });

  it('refuses an empty client secret at once', async () => {
    const c = await tx(admin, (q) => filing.createConnection(q, admin, opts, uk, { authority: 'hmrc', environment: 'standin', identifier: '123456789', clientId: 'x', clientSecret: '' as any }).catch(() => null));
    assert.equal(c, null); // an empty secret is refused at once
  });
});

describe('FBR: token and a validated sample invoice', () => {
  it('checks the token and validates a sample at the sandbox addresses, registering nothing', async () => {
    const c = await tx(admin, (q) => filing.createConnection(q, admin, sb, pak, { authority: 'fbr', environment: 'sandbox', identifier: '1234567-8', token: 'sandbox-token-123' }));
    seen.length = 0;
    const r = await tx(admin, (q) => filing.testConnection(q, admin, sb, c.id, browser));
    assert.equal(r.ok, true, JSON.stringify(r.checks));
    assert.deepEqual(seen, ['GET https://gw.fbr.gov.pk/pdi/v1/provinces', 'POST https://gw.fbr.gov.pk/di_data/v1/di/validateinvoicedata_sb']);
    const subs = await tx(admin, (q) => filing.listSubmissions(q, admin, pak));
    assert.equal(subs.length, 0);
    await tx(admin, (q) => filing.retireConnection(q, admin, c.id));
  });

  it('shows a refused token as a failed step', async () => {
    const c = await tx(admin, (q) => filing.createConnection(q, admin, opts, pak, { authority: 'fbr', environment: 'standin', identifier: '1234567-8', token: 'bad token with spaces' }));
    const r = await tx(admin, (q) => filing.testConnection(q, admin, opts, c.id, browser));
    assert.equal(r.ok, false);
    assert.match(r.checks[0].detail, /refused the security token/);
    await tx(admin, (q) => filing.retireConnection(q, admin, c.id));
  });
});

describe('IRP: sign-in and GSTIN details', () => {
  it('signs in again and reads the company\'s GSTIN at the sandbox address', async () => {
    const c = await tx(admin, (q) => filing.createConnection(q, admin, sb, ind, { authority: 'irp', environment: 'sandbox', identifier: '27AAPFU0939F1ZV',
      username: 'baats_api', password: 'pw', clientId: 'cid', clientSecret: 'cs', publicKey: irpStandinPublicKey() }));
    assert.equal(c.status, 'connected');
    seen.length = 0;
    const r = await tx(admin, (q) => filing.testConnection(q, admin, sb, c.id, browser));
    assert.equal(r.ok, true, JSON.stringify(r.checks));
    assert.match(r.checks[1].detail, /Stand-in Trader Pvt Ltd, status ACT/);
    assert.deepEqual(seen, ['POST https://einv-apisandbox.nic.in/eivital/v1.04/auth', 'GET https://einv-apisandbox.nic.in/eivital/v1.04/Master/gstin/27AAPFU0939F1ZV']);
  });
});
