/**
 * Base class for all indexers (mint, auction, sales, ...).
 *
 * Owns the polling loop, the per-(project, chain) state load/save, and a
 * very small event emitter API. Subclasses implement `poll()` and emit
 * `OnchainEvent`s; consumers (typically `eventPoller`) listen for those
 * events and pipe them into enrichment + tweet formatting.
 *
 * Why class-based when most of the codebase is functional: indexers need
 * lifecycle hooks (start, stop, restart on config change) and shared state
 * that's easier to express as a stateful object than as a closure chain.
 */
import { EventEmitter } from 'events';
import type { ProjectConfig, ProjectState, OnchainEvent } from '../types.js';
import { loadState, saveState } from '../lib/stateManager.js';

export interface IndexerConfig {
  project: ProjectConfig;
  chainId: number;
  pollingInterval?: number;
}

/**
 * Base class for all indexers
 * Provides common functionality for event discovery, state management, and lifecycle
 */
export abstract class BaseIndexer extends EventEmitter {
  protected config: IndexerConfig;
  protected state: ProjectState;
  protected isRunning = false;
  protected pollingTimer: NodeJS.Timeout | null = null;

  constructor(config: IndexerConfig) {
    super();
    this.config = config;
    this.state = loadState(config.project.id, config.chainId);
  }

  /**
   * Get the indexer name for logging
   */
  abstract get name(): string;

  /**
   * Start the indexer
   */
  async start(): Promise<void> {
    if (this.isRunning) {
      console.log(`[${this.name}] Already running`);
      return;
    }

    console.log(`[${this.name}] Starting...`);
    this.isRunning = true;

    // Initial index
    await this.index();

    // Start polling
    this.startPolling();
  }

  /**
   * Stop the indexer
   */
  stop(): void {
    console.log(`[${this.name}] Stopping...`);
    this.isRunning = false;

    if (this.pollingTimer) {
      clearTimeout(this.pollingTimer);
      this.pollingTimer = null;
    }

    // Save state on shutdown
    saveState(this.state);
  }

  /**
   * Run the indexing logic (implemented by subclasses)
   */
  protected abstract index(): Promise<void>;

  /**
   * Get the polling interval in ms (can be overridden for dynamic intervals)
   */
  protected getPollingInterval(): number {
    return this.config.pollingInterval || 60_000; // Default: 1 minute
  }

  /**
   * Start the polling loop
   */
  protected startPolling(): void {
    if (!this.isRunning) return;

    const interval = this.getPollingInterval();

    this.pollingTimer = setTimeout(async () => {
      try {
        await this.index();
      } catch (error) {
        console.error(`[${this.name}] Error during indexing:`, error);
      }
      this.startPolling(); // Schedule next poll
    }, interval);
  }

  /**
   * Emit a new event (for the event pipeline to process)
   */
  protected emitEvent(event: OnchainEvent): void {
    this.emit('event', event);
  }

  /**
   * Get the current state
   */
  getState(): ProjectState {
    return this.state;
  }

  /**
   * Get indexer stats
   */
  getStats(): {
    name: string;
    isRunning: boolean;
    lastIndexedBlock: string;
    pollingInterval: number;
  } {
    return {
      name: this.name,
      isRunning: this.isRunning,
      lastIndexedBlock: this.state.lastIndexedBlock.toString(),
      pollingInterval: this.getPollingInterval(),
    };
  }
}
