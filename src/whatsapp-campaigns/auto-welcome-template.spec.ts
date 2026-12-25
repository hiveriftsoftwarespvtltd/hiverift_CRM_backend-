import { Types } from 'mongoose';
import { WhatsappInboxService } from './services/whatsapp-inbox.service';

describe('WhatsappInboxService Auto Welcome Follow-up Template', () => {
  const buildService = (overrides: Record<string, any> = {}) => {
    const savedMessages: any[] = [];
    const mockMessageModel: any = jest.fn().mockImplementation((doc: any) => ({
      ...doc,
      save: jest.fn().mockImplementation(async () => {
        savedMessages.push(doc);
        return doc;
      }),
    }));
    mockMessageModel.exists = jest.fn().mockResolvedValue(overrides.recentDup ?? null);

    const mockConversationModel: any = {
      findOneAndUpdate: jest.fn().mockResolvedValue({ _id: new Types.ObjectId() }),
      updateOne: jest.fn().mockResolvedValue({ modifiedCount: 1 }),
    };

    const mockLeadModel: any = {
      findByIdAndUpdate: jest.fn().mockResolvedValue({}),
    };

    const mockTemplateModel: any = {
      findOne: jest.fn().mockReturnValue({
        sort: jest.fn().mockReturnValue({
          lean: jest.fn().mockResolvedValue(
            overrides.template !== undefined
              ? overrides.template
              : {
                  name: 'hiverift_followup_1',
                  language: 'en',
                  status: 'APPROVED',
                  body: 'Hi {{1}},\nJust following up on your enquiry with HiveRift Softwares.',
                },
          ),
        }),
      }),
    };

    const mockMetaService: any = {
      sendWhatsAppTemplateMessage: jest.fn().mockResolvedValue({
        success: true,
        whatsappMessageId: 'wamid.test.123',
      }),
    };

    const mockOptoutService: any = {
      getOptedOutPhoneSet: jest.fn().mockResolvedValue(overrides.optedOutSet ?? new Set()),
    };

    const noop: any = {};
    const service = new WhatsappInboxService(
      mockConversationModel,
      mockMessageModel,
      noop,
      mockLeadModel,
      noop,
      noop,
      mockTemplateModel,
      mockMetaService,
      mockOptoutService,
    );

    return {
      service,
      savedMessages,
      mockMetaService,
      mockLeadModel,
      mockMessageModel,
      mockConversationModel,
    };
  };

  it('sends hiverift_followup_1 with lead name as {{1}} and logs inbox + lead message', async () => {
    const { service, savedMessages, mockMetaService, mockLeadModel } = buildService();
    const leadId = new Types.ObjectId();

    await service.sendAutoWelcomeFollowupTemplate({
      _id: leadId,
      name: 'Shivir Gaur',
      phone: '8076102073',
      whatsapp: '8076102073',
    });

    expect(mockMetaService.sendWhatsAppTemplateMessage).toHaveBeenCalledWith(
      '8076102073',
      'hiverift_followup_1',
      ['Shivir Gaur'],
      'en',
    );
    expect(savedMessages).toHaveLength(1);
    expect(savedMessages[0].templateName).toBe('hiverift_followup_1');
    expect(savedMessages[0].messageContent).toContain('Hi Shivir Gaur,');
    expect(mockLeadModel.findByIdAndUpdate).toHaveBeenCalledWith(
      leadId,
      expect.objectContaining({
        $push: expect.objectContaining({
          messages: expect.objectContaining({ templateName: 'hiverift_followup_1', status: 'sent' }),
        }),
      }),
    );
  });

  it('uses "there" fallback when lead name is generic like "Facebook Lead"', async () => {
    const { service, mockMetaService } = buildService();

    await service.sendAutoWelcomeFollowupTemplate({
      _id: new Types.ObjectId(),
      name: 'Facebook Lead',
      phone: '9876543210',
    });

    expect(mockMetaService.sendWhatsAppTemplateMessage).toHaveBeenCalledWith(
      '9876543210',
      'hiverift_followup_1',
      ['there'],
      'en',
    );
  });

  it('skips opted-out contacts and 24h duplicates', async () => {
    const s1 = buildService({ optedOutSet: new Set(['9876543210']) });
    await s1.service.sendAutoWelcomeFollowupTemplate({ name: 'Test', phone: '9876543210' });
    expect(s1.mockMetaService.sendWhatsAppTemplateMessage).not.toHaveBeenCalled();

    const s2 = buildService({ recentDup: { _id: new Types.ObjectId() } });
    await s2.service.sendAutoWelcomeFollowupTemplate({ name: 'Test', phone: '9876543210' });
    expect(s2.mockMetaService.sendWhatsAppTemplateMessage).not.toHaveBeenCalled();
  });
});
