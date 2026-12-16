import { Injectable, Logger, OnModuleInit, OnModuleDestroy } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { ConfigService } from '@nestjs/config';
import { Model } from 'mongoose';
import {
  GoogleSyncEvent,
  GoogleSyncEventDocument,
  SyncEventStatus,
} from '../schemas/google-sync-event.schema';
import { GoogleSyncService } from './google-sync.service';

@Injectable()
export class GoogleSyncWorkerService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(GoogleSyncWorkerService.name);
  private timer: NodeJS.Timeout | null = null;
  private isRunning = false;
  private isShuttingDown = false;

  constructor(
    @InjectModel(GoogleSyncEvent.name)
    private readonly eventModel: Model<GoogleSyncEventDocument>,
    private readonly syncService: GoogleSyncService,
    private readonly configService: ConfigService,
  ) {}

  async onModuleInit() {
    if (this.configService.get<string>('GOOGLE_SYNC_ENABLED') === 'false') {
      this.logger.log('Google Sheets Sync Worker disabled via GOOGLE_SYNC_ENABLED=false');
      return;
    }

    // Recover orphaned PROCESSING locks left behind by unexpected restarts
    try {
      await this.eventModel.updateMany(
        { status: SyncEventStatus.PROCESSING },
        { $set: { status: SyncEventStatus.PENDING }, $unset: { workerLockedUntil: '' } },
      );
    } catch (e: any) {
      this.logger.warn(`Recovery warning on startup: ${e.message}`);
    }

    this.logger.log('Starting Google Sheets Sync Outbox Worker (5s heartbeat)...');
    this.timer = setInterval(() => this.tick(), 5000);
  }

  onModuleDestroy() {
    this.isShuttingDown = true;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  triggerImmediate() {
    if (!this.isShuttingDown) {
      setImmediate(() => this.tick());
    }
  }

  private async tick() {
    if (this.isRunning || this.isShuttingDown) return;
    this.isRunning = true;

    try {
      const batchSize = Math.min(
        50,
        Math.max(5, Number(this.configService.get<string>('GOOGLE_SYNC_BATCH_SIZE') || 20)),
      );

      for (let i = 0; i < batchSize; i++) {
        if (this.isShuttingDown) break;

        const now = new Date();
        const lockUntil = new Date(Date.now() + 60 * 1000);

        const nextEvt = await this.eventModel.findOneAndUpdate(
          {
            sourceSystem: 'crm',
            destinationSystem: 'google_sheets',
            status: SyncEventStatus.PENDING,
            $or: [
              { nextRetryAt: null },
              { nextRetryAt: { $exists: false } },
              { nextRetryAt: { $lte: now } },
            ],
            $and: [
              {
                $or: [
                  { workerLockedUntil: null },
                  { workerLockedUntil: { $exists: false } },
                  { workerLockedUntil: { $lte: now } },
                ],
              },
            ],
          },
          {
            $set: {
              status: SyncEventStatus.PROCESSING,
              workerLockedUntil: lockUntil,
            },
          },
          { returnDocument: 'after', sort: { createdAt: 1 } },
        );

        if (!nextEvt) break;

        await this.syncService.processCrmToSheetsEvent(nextEvt);
      }
    } catch (err: any) {
      this.logger.error(`Google Sheets worker tick error: ${err.message}`);
    } finally {
      this.isRunning = false;
    }
  }
}
