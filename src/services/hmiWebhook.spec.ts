import {
  buildHmiLeadPayload,
  buildHmiPayloadFromLeadDoc,
  pushLeadToHmi,
  pushLeadsBatchToHmi,
} from './hmiWebhook';

describe('HMI Live Webhook Helper', () => {
  const originalEnv = process.env;
  const originalFetch = global.fetch;

  beforeEach(() => {
    jest.resetAllMocks();
    process.env = { ...originalEnv };
    delete process.env.HMI_WEBHOOK_URL;
    delete process.env.HMI_CRM_WEBHOOK_SECRET;
  });

  afterAll(() => {
    process.env = originalEnv;
    global.fetch = originalFetch;
  });

  it('extracts strictly Zero-PII fields and omits name/phone/email/notes/ip', () => {
    const doc = {
      leadId: 'LEAD-0999',
      name: 'Secret Customer',
      phone: '9999999999',
      whatsapp: '9999999999',
      email: 'secret@example.com',
      notes: [{ text: 'private note' }],
      ipAddress: '1.2.3.4',
      status: 'interested',
      source: 'META',
      city: 'Delhi',
      estimatedValue: 45000,
      utmCampaign: 'Bundle Campaign',
      utmSource: 'meta',
      utmMedium: 'paid_social',
      createdAt: new Date('2026-12-30T14:30:00.000Z'),
    };

    const payload = buildHmiLeadPayload(buildHmiPayloadFromLeadDoc(doc, new Date('2026-12-30T15:05:00.000Z')));
    expect(payload).toEqual({
      leadId: 'LEAD-0999',
      status: 'INTERESTED',
      source: 'META',
      city: 'Delhi',
      estimatedValue: 45000,
      utmCampaign: 'Bundle Campaign',
      utmSource: 'meta',
      utmMedium: 'paid_social',
      createdAt: '2026-12-30T14:30:00.000Z',
      occurredAtUtc: '2026-12-30T15:05:00.000Z',
    });
    expect(payload).not.toHaveProperty('name');
    expect(payload).not.toHaveProperty('phone');
    expect(payload).not.toHaveProperty('whatsapp');
    expect(payload).not.toHaveProperty('email');
    expect(payload).not.toHaveProperty('notes');
    expect(payload).not.toHaveProperty('ipAddress');
  });

  it('sets estimatedValue to null when 0/negative and truncates city to 60 chars', () => {
    const p1 = buildHmiLeadPayload({
      leadId: 'LEAD-1',
      status: 'new',
      estimatedValue: 0,
      city: 'A'.repeat(100),
    });
    expect(p1?.estimatedValue).toBeNull();
    expect(p1?.city?.length).toBe(60);

    const p2 = buildHmiLeadPayload({
      leadId: 'LEAD-2',
      status: 'lost',
      estimatedValue: -500,
    });
    expect(p2?.estimatedValue).toBeNull();
  });

  it('is a safe no-op when HMI env vars are not configured', async () => {
    const mockFetch = jest.fn();
    global.fetch = mockFetch as any;

    await pushLeadToHmi({ leadId: 'LEAD-0001', status: 'INTERESTED' });
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('sends POST with X-HMI-Webhook-Secret header and handles errors without throwing', async () => {
    process.env.HMI_WEBHOOK_URL = 'https://hmi.hiverift.com/api/integrations/crm/webhook';
    process.env.HMI_CRM_WEBHOOK_SECRET = 'test-secret-placeholder';

    const mockFetch = jest.fn().mockResolvedValue({ ok: true, status: 201 });
    global.fetch = mockFetch as any;

    await pushLeadToHmi({
      leadId: 'LEAD-0001',
      status: 'interested',
      source: 'META',
      estimatedValue: 15000,
    });

    expect(mockFetch).toHaveBeenCalledTimes(1);
    const [url, opts] = mockFetch.mock.calls[0];
    expect(url).toBe('https://hmi.hiverift.com/api/integrations/crm/webhook');
    expect(opts.method).toBe('POST');
    expect(opts.headers['X-HMI-Webhook-Secret']).toBe('test-secret-placeholder');
    expect(JSON.parse(opts.body).status).toBe('INTERESTED');

    // Network failure must NOT throw
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
    global.fetch = jest.fn().mockRejectedValue(new Error('network down')) as any;
    await expect(pushLeadToHmi({ leadId: 'LEAD-0002', status: 'NEW' })).resolves.toBeUndefined();
    expect(warnSpy).toHaveBeenCalled();
    warnSpy.mockRestore();
  });

  it('chunks bulk batches into <= 500 leads per request', async () => {
    process.env.HMI_WEBHOOK_URL = 'https://hmi.hiverift.com/api/integrations/crm/webhook';
    process.env.HMI_CRM_WEBHOOK_SECRET = 'test-secret-placeholder';

    const mockFetch = jest.fn().mockResolvedValue({ ok: true, status: 201 });
    global.fetch = mockFetch as any;

    const leads = Array.from({ length: 505 }, (_, i) => ({
      leadId: `LEAD-${i + 1}`,
      status: 'NEW',
      source: 'META',
    }));

    await pushLeadsBatchToHmi(leads);
    expect(mockFetch).toHaveBeenCalledTimes(2);
    expect(JSON.parse(mockFetch.mock.calls[0][1].body).leads).toHaveLength(500);
    expect(JSON.parse(mockFetch.mock.calls[1][1].body).leads).toHaveLength(5);
  });
});
