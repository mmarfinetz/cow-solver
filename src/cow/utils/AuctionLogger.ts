import * as fs from 'fs';
import * as path from 'path';
import logger from '../../utils/logger';
import { CoWAuction, CoWSolution } from '../types';

/**
 * Entry logged for each auction
 */
export interface AuctionLogEntry {
  timestamp: string;
  auctionId: string;
  network: string;
  env: string;
  rawAuction: CoWAuction;
  ourSolution?: CoWSolution[];
  solveTimeMs: number;
  error?: string;
  orderCount: number;
  liquidityCount: number;
}

/**
 * Entry logged for each /notify callback
 */
export interface NotifyLogEntry {
  timestamp: string;
  auctionId: string;
  solutionId: number;
  network: string;
  env: string;
  kind: string;
  rawPayload: unknown;
}

/**
 * AuctionLogger - Persists auction data to JSON files for analysis
 *
 * Directory structure: data/auctions/{network}/{YYYY-MM-DD}/auction-{id}.json
 *
 * IMPORTANT: All writes are non-blocking (via setImmediate) to never
 * impact the 4-second solve deadline.
 */
export class AuctionLogger {
  private readonly baseDir: string;
  private readonly enabled: boolean;
  private writeQueue: Array<{ path: string; data: string }> = [];
  private isProcessing = false;

  constructor(baseDir = 'data/auctions') {
    this.baseDir = baseDir;
    this.enabled = process.env.AUCTION_LOGGING_ENABLED === 'true';

    if (this.enabled) {
      logger.info(`AuctionLogger enabled, writing to ${this.baseDir}`);
    }
  }

  /**
   * Log an auction - fire and forget, never blocks
   */
  logAuction(entry: AuctionLogEntry): void {
    if (!this.enabled) return;

    const date = new Date().toISOString().split('T')[0]; // YYYY-MM-DD
    const sanitizedId = this.sanitizeFilename(entry.auctionId);
    const dir = path.join(this.baseDir, entry.network, date);
    const filePath = path.join(dir, `auction-${sanitizedId}.json`);

    // Queue the write operation
    this.queueWrite(filePath, JSON.stringify(entry, null, 2), dir);
  }

  /**
   * Log a /notify callback - fire and forget, never blocks
   */
  logNotify(entry: NotifyLogEntry): void {
    if (!this.enabled) return;

    const date = new Date().toISOString().split('T')[0];
    const sanitizedId = this.sanitizeFilename(entry.auctionId);
    const dir = path.join(this.baseDir, entry.network, date, 'notify');
    const filePath = path.join(dir, `notify-${sanitizedId}-${entry.solutionId}.json`);

    this.queueWrite(filePath, JSON.stringify(entry, null, 2), dir);
  }

  /**
   * Queue a write operation to be processed asynchronously
   */
  private queueWrite(filePath: string, data: string, dir: string): void {
    // Use setImmediate to completely defer - never block the solve path
    setImmediate(() => {
      this.writeAsync(filePath, data, dir).catch(err => {
        logger.warn(`AuctionLogger write failed: ${err.message}`, {
          path: filePath,
          error: err.message,
        });
      });
    });
  }

  /**
   * Perform the actual async write
   */
  private async writeAsync(filePath: string, data: string, dir: string): Promise<void> {
    try {
      // Ensure directory exists
      await fs.promises.mkdir(dir, { recursive: true });

      // Write the file
      await fs.promises.writeFile(filePath, data, 'utf8');

      logger.debug(`AuctionLogger: wrote ${filePath}`);
    } catch (err) {
      // Log but don't throw - we never want logging to break the solver
      const error = err as Error;
      logger.warn(`AuctionLogger write error: ${error.message}`);
    }
  }

  /**
   * Sanitize auction ID for use as filename
   */
  private sanitizeFilename(id: string): string {
    // Remove any characters that aren't alphanumeric, dash, or underscore
    return id.replace(/[^a-zA-Z0-9_-]/g, '_').substring(0, 100);
  }

  /**
   * Check if logging is enabled
   */
  isEnabled(): boolean {
    return this.enabled;
  }

  /**
   * Get stats about logged auctions (for /health endpoint)
   */
  async getStats(): Promise<{ enabled: boolean; baseDir: string; networks?: string[] }> {
    const stats: { enabled: boolean; baseDir: string; networks?: string[] } = {
      enabled: this.enabled,
      baseDir: this.baseDir,
    };

    if (this.enabled) {
      try {
        const networks = await fs.promises.readdir(this.baseDir);
        stats.networks = networks.filter(n => !n.startsWith('.'));
      } catch {
        // Directory may not exist yet
        stats.networks = [];
      }
    }

    return stats;
  }
}

// Singleton instance
export const auctionLogger = new AuctionLogger();
