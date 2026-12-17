import {
  Body,
  Controller,
  Get,
  HttpException,
  HttpStatus,
  Post,
  Req,
  Res,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import { Public } from '../../common/decorators/public.decorator';
import { CollectTouchpointDto, RecordConsentDto } from '../dto/collect-touchpoint.dto';
import { CollectEventDto } from '../dto/collect-event.dto';
import { TouchpointCollectorService } from '../services/touchpoint-collector.service';
import { ExternalIntegrationsService } from '../services/external-integrations.service';

@Controller('attribution/public')
export class AttributionPublicController {
  private readonly rateBuckets = new Map<string, { count: number; resetAt: number }>();

  constructor(
    private readonly touchpointCollector: TouchpointCollectorService,
    private readonly externalIntegrations: ExternalIntegrationsService,
  ) {}

  private enforceRateLimit(req: Request, maxPerMinute = 180) {
    const ip =
      (req.headers['x-forwarded-for'] as string)?.split(',')[0]?.trim() ||
      req.socket?.remoteAddress ||
      'unknown';
    const now = Date.now();
    const bucket = this.rateBuckets.get(ip);
    if (!bucket || bucket.resetAt <= now) {
      if (this.rateBuckets.size > 5000) this.rateBuckets.clear();
      this.rateBuckets.set(ip, { count: 1, resetAt: now + 60_000 });
      return;
    }
    bucket.count++;
    if (bucket.count > maxPerMinute) {
      throw new HttpException('Rate limit exceeded', HttpStatus.TOO_MANY_REQUESTS);
    }
  }

  @Post('touchpoint')
  @Public()
  async captureTouchpoint(@Body() dto: CollectTouchpointDto, @Req() req: Request) {
    this.enforceRateLimit(req);
    const data = await this.touchpointCollector.collectTouchpoint(dto);
    return { message: 'Touchpoint processed', data };
  }

  @Post('event')
  @Public()
  async captureWebEvent(@Body() dto: CollectEventDto, @Req() req: Request) {
    this.enforceRateLimit(req);
    const data = await this.touchpointCollector.collectPublicWebEvent(dto);
    return { message: 'Tracking event recorded', data };
  }

  @Post('consent')
  @Public()
  async recordConsent(@Body() dto: RecordConsentDto, @Req() req: Request) {
    this.enforceRateLimit(req, 60);
    const data = await this.touchpointCollector.recordConsent(dto);
    return { message: 'Consent preference saved', data };
  }

  @Get('sdk.js')
  @Public()
  serveWebsiteSdk(@Req() req: Request, @Res() res: Response) {
    const proto = (req.headers['x-forwarded-proto'] as string) || req.protocol || 'https';
    const host = req.get('host') || 'localhost:5000';
    const apiBaseUrl = `${proto}://${host}/api/v1`;
    const script = this.externalIntegrations.generateWebsiteSdkScript(apiBaseUrl);
    res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
    res.setHeader('Cache-Control', 'public, max-age=300');
    res.send(script);
  }
}
