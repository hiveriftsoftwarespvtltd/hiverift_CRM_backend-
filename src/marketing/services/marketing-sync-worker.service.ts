import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { MarketingSyncService } from './marketing-sync.service';

@Injectable()
export class MarketingSyncWorkerService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(MarketingSyncWorkerService.name);
  private intervalHandle: NodeJS.Timeout | null = null;
  private isRunning = false;
  private lastRunAt: Date | null = null;

  constructor(private readonly marketingSyncService: MarketingSyncService) {}

  onModuleInit(): void {
    // Non-blocking startup backfill + orphan reconciliation
    setImmediate(() => {
      void this.runCycle(true);
    });

    // Incremental safety-net sweep every 60 seconds (also picks up Google Sheets / manual DB updates)
    this.intervalHandle = setInterval(() => {
      void this.runCycle(false);
    }, 60_000);

    // Unref timer so test runners and graceful shutdowns exit cleanly
    if (typeof this.intervalHandle.unref === 'function') {
      this.intervalHandle.unref();
    }
  }

  onModuleDestroy(): void {
    if (this.intervalHandle) {
      clearInterval(this.intervalHandle);
      this.intervalHandle = null;
    }
  }

  async runCycle(fullReconciliation = false): Promise<{ synced: number; deleted: number } | null> {
    if (this.isRunning) {
      return null;
    }
    this.isRunning = true;
    const cycleStart = new Date();
    try {
      const since =
        fullReconciliation || !this.lastRunAt
          ? undefined
          : new Date(this.lastRunAt.getTime() - 120_000); // 2-minute overlap buffer for clock skew
      const result = await this.marketingSyncService.syncIncremental(since);
      this.lastRunAt = cycleStart;
      if (result.synced > 0 || result.deleted > 0) {
        this.logger.debug(
          `Marketing sync cycle (${fullReconciliation ? 'full' : 'incremental'}): synced=${result.synced}, deleted=${result.deleted}`,
        );
      }
      return result;
    } catch (err: any) {
      this.logger.error(`Marketing sync worker failed: ${err?.message || err}`);
      return null;
    } finally {
      this.isRunning = false;
    }
  }
}
