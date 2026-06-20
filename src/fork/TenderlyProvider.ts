import { ethers, providers, BigNumber } from 'ethers';
import axios, { AxiosInstance } from 'axios';
import { logInfo, logError, logDebug, logWarn } from '../utils/logger';

/**
 * Tenderly Fork Configuration
 */
export interface TenderlyForkConfig {
  apiKey: string;
  user: string;
  project: string;
  network: string; // 'mainnet', 'goerli', etc.
  blockNumber?: number;
  chainId?: number;
}

/**
 * Tenderly Virtual TestNet Response (replaces deprecated Fork API)
 */
interface TenderlyVNetResponse {
  id: string;
  slug: string;
  display_name: string;
  rpcs: Array<{
    name: string;
    url: string;
  }>;
  fork_config: {
    network_id: number;
    block_number: number;
  };
}

/**
 * Tenderly Fork Response (DEPRECATED - kept for backwards compatibility)
 */
interface TenderlyForkResponse {
  simulation_fork: {
    id: string;
    network_id: string;
    block_number: number;
    transaction_index: number;
    timestamp: string;
    global_head: string;
  };
}

/**
 * Tenderly Fork Snapshot
 */
interface TenderlySnapshot {
  id: string;
  name: string;
  timestamp: string;
}

/**
 * Tenderly Transaction Simulation Request
 */
interface TenderlySimulationRequest {
  network_id: string;
  block_number?: number;
  from: string;
  to: string;
  input: string;
  gas?: number;
  gas_price?: string;
  value?: string;
  save?: boolean;
  save_if_fails?: boolean;
  simulation_type?: 'quick' | 'full';
}

/**
 * Tenderly Provider - Manages Tenderly forks and simulations
 *
 * Key advantages over local Hardhat:
 * - 10x faster fork creation
 * - Persistent state with snapshots
 * - Transaction simulation without gas costs
 * - Advanced debugging tools
 * - Real-time monitoring
 */
export class TenderlyProvider {
  private config: TenderlyForkConfig;
  private api: AxiosInstance;
  private currentFork: string | null = null;
  private provider: providers.JsonRpcProvider | null = null;
  private forkCache: Map<number, string> = new Map(); // blockNumber -> vnetId
  private rpcUrlCache: Map<string, string> = new Map(); // vnetId -> rpcUrl
  private snapshotCache: Map<string, TenderlySnapshot[]> = new Map(); // forkId -> snapshots

  constructor(config: TenderlyForkConfig) {
    this.config = config;

    // Initialize Tenderly API client
    this.api = axios.create({
      baseURL: 'https://api.tenderly.co/api/v1',
      headers: {
        'X-Access-Key': config.apiKey,
        'Content-Type': 'application/json',
      },
      timeout: 30000,
    });

    logInfo('TenderlyProvider initialized', {
      user: config.user,
      project: config.project,
      network: config.network,
    });
  }

  /**
   * Create a new Tenderly Virtual TestNet at a specific block
   * (Replaces deprecated Fork API)
   */
  async createFork(blockNumber?: number, description?: string): Promise<string> {
    const targetBlock = blockNumber || this.config.blockNumber || 'latest';

    // Check cache first
    if (typeof targetBlock === 'number' && this.forkCache.has(targetBlock)) {
      const cachedForkId = this.forkCache.get(targetBlock)!;
      logDebug('Using cached Tenderly VNet', { vnetId: cachedForkId, blockNumber: targetBlock });
      this.currentFork = cachedForkId;
      return cachedForkId;
    }

    try {
      logInfo('Creating Tenderly Virtual TestNet', {
        network: this.config.network,
        blockNumber: targetBlock,
        description
      });

      const slug = `vnet-${Date.now()}-${Math.random().toString(36).substring(7)}`;
      const displayName = description || `Virtual TestNet ${targetBlock}`;

      const payload = {
        slug: slug,
        display_name: displayName,
        fork_config: {
          network_id: parseInt(this.getNetworkId()),
          block_number: targetBlock
        },
        virtual_network_config: {
          chain_config: {
            chain_id: this.config.chainId || 1
          }
        },
        sync_state_config: {
          enabled: false
        },
        explorer_page_config: {
          enabled: false,
          verification_visibility: 'bytecode'
        }
      };

      // Use 'me' as account identifier for Virtual TestNets API
      const response = await this.api.post<TenderlyVNetResponse>(
        `/account/me/project/${this.config.project}/vnets`,
        payload
      );

      const vnetId = response.data.id;
      const actualBlock = response.data.fork_config.block_number;

      // Get Admin RPC URL from response
      const adminRpc = response.data.rpcs.find(rpc => rpc.name === 'Admin RPC');
      if (adminRpc) {
        this.rpcUrlCache.set(vnetId, adminRpc.url);
      }

      logInfo('Tenderly Virtual TestNet created', {
        vnetId,
        slug: response.data.slug,
        blockNumber: actualBlock,
        networkId: response.data.fork_config.network_id,
        rpcUrl: adminRpc?.url,
      });

      this.currentFork = vnetId;
      if (actualBlock && typeof actualBlock === 'number') {
        this.forkCache.set(actualBlock, vnetId);
      }

      return vnetId;
    } catch (error: any) {
      logError('Failed to create Tenderly Virtual TestNet', error);
      throw new Error(`Tenderly Virtual TestNet creation failed: ${error.message}`);
    }
  }

  /**
   * Get provider for the current or specified Virtual TestNet
   */
  async getProvider(vnetId?: string): Promise<providers.JsonRpcProvider> {
    const targetVNet = vnetId || this.currentFork;

    if (!targetVNet) {
      throw new Error('No Virtual TestNet available. Call createFork() first.');
    }

    // Return cached provider if same vnet
    if (this.provider && this.currentFork === targetVNet) {
      return this.provider;
    }

    // Get RPC URL from cache, or fallback to old fork URL format
    const vnetRpcUrl = this.rpcUrlCache.get(targetVNet) || `https://rpc.tenderly.co/fork/${targetVNet}`;
    this.provider = new ethers.providers.JsonRpcProvider(vnetRpcUrl);

    logDebug('Tenderly VNet provider initialized', { vnetId: targetVNet, rpcUrl: vnetRpcUrl });

    return this.provider;
  }

  /**
   * Create a snapshot of the current fork state
   */
  async createSnapshot(name?: string): Promise<string> {
    if (!this.currentFork) {
      throw new Error('No active fork. Call createFork() first.');
    }

    try {
      const snapshotName = name || `snapshot-${Date.now()}`;

      const response = await this.api.post(
        `/account/${this.config.user}/project/${this.config.project}/fork/${this.currentFork}/snapshot`,
        { name: snapshotName }
      );

      const snapshotId = response.data.id;

      logInfo('Tenderly snapshot created', {
        forkId: this.currentFork,
        snapshotId,
        name: snapshotName,
      });

      return snapshotId;
    } catch (error: any) {
      logError('Failed to create Tenderly snapshot', error);
      throw new Error(`Snapshot creation failed: ${error.message}`);
    }
  }

  /**
   * Restore a fork to a previous snapshot
   */
  async restoreSnapshot(snapshotId: string): Promise<void> {
    if (!this.currentFork) {
      throw new Error('No active fork. Call createFork() first.');
    }

    try {
      await this.api.post(
        `/account/${this.config.user}/project/${this.config.project}/fork/${this.currentFork}/snapshot/${snapshotId}/restore`
      );

      logInfo('Tenderly snapshot restored', {
        forkId: this.currentFork,
        snapshotId,
      });
    } catch (error: any) {
      logError('Failed to restore Tenderly snapshot', error);
      throw new Error(`Snapshot restoration failed: ${error.message}`);
    }
  }

  /**
   * Simulate a transaction on the fork without executing it
   */
  async simulateTransaction(request: TenderlySimulationRequest): Promise<any> {
    if (!this.currentFork) {
      throw new Error('No active fork. Call createFork() first.');
    }

    try {
      const response = await this.api.post(
        `/account/${this.config.user}/project/${this.config.project}/fork/${this.currentFork}/simulate`,
        {
          ...request,
          save: request.save ?? false,
          save_if_fails: request.save_if_fails ?? false,
          simulation_type: request.simulation_type ?? 'quick',
        }
      );

      logDebug('Transaction simulation complete', {
        forkId: this.currentFork,
        success: response.data.transaction.status,
        gasUsed: response.data.transaction.gas_used,
      });

      return response.data;
    } catch (error: any) {
      logError('Transaction simulation failed', error);
      throw new Error(`Simulation failed: ${error.message}`);
    }
  }

  /**
   * Delete the current fork to free resources
   */
  async deleteFork(forkId?: string): Promise<void> {
    const targetFork = forkId || this.currentFork;

    if (!targetFork) {
      logWarn('No fork to delete');
      return;
    }

    try {
      await this.api.delete(
        `/account/${this.config.user}/project/${this.config.project}/fork/${targetFork}`
      );

      logInfo('Tenderly fork deleted', { forkId: targetFork });

      if (targetFork === this.currentFork) {
        this.currentFork = null;
        this.provider = null;
      }

      // Remove from cache
      for (const [blockNumber, cachedForkId] of Array.from(this.forkCache.entries())) {
        if (cachedForkId === targetFork) {
          this.forkCache.delete(blockNumber);
          break;
        }
      }
    } catch (error: any) {
      logError('Failed to delete Tenderly fork', error);
      throw new Error(`Fork deletion failed: ${error.message}`);
    }
  }

  /**
   * List all active forks
   */
  async listForks(): Promise<any[]> {
    try {
      const response = await this.api.get(
        `/account/${this.config.user}/project/${this.config.project}/forks`
      );

      return response.data.forks || [];
    } catch (error: any) {
      logError('Failed to list Tenderly forks', error);
      return [];
    }
  }

  /**
   * Get current fork ID
   */
  getCurrentForkId(): string | null {
    return this.currentFork;
  }

  /**
   * Get fork RPC URL
   */
  getForkRpcUrl(forkId?: string): string {
    const targetFork = forkId || this.currentFork;
    if (!targetFork) {
      throw new Error('No fork available');
    }
    return `https://rpc.tenderly.co/fork/${targetFork}`;
  }

  /**
   * Get network ID for Tenderly API
   */
  private getNetworkId(): string {
    const networkMap: Record<string, string> = {
      mainnet: '1',
      goerli: '5',
      sepolia: '11155111',
      arbitrum: '42161',
      optimism: '10',
      polygon: '137',
      base: '8453',
    };

    return networkMap[this.config.network] || this.config.chainId?.toString() || '1';
  }

  /**
   * Batch simulate multiple transactions
   */
  async batchSimulate(requests: TenderlySimulationRequest[]): Promise<any[]> {
    if (!this.currentFork) {
      throw new Error('No active fork. Call createFork() first.');
    }

    try {
      const simulations = await Promise.all(
        requests.map(req => this.simulateTransaction(req))
      );

      logInfo('Batch simulation complete', {
        forkId: this.currentFork,
        count: simulations.length,
        successful: simulations.filter(s => s.transaction.status).length,
      });

      return simulations;
    } catch (error: any) {
      logError('Batch simulation failed', error);
      throw error;
    }
  }

  /**
   * Get fork info
   */
  async getForkInfo(forkId?: string): Promise<any> {
    const targetFork = forkId || this.currentFork;

    if (!targetFork) {
      throw new Error('No fork available');
    }

    try {
      const response = await this.api.get(
        `/account/${this.config.user}/project/${this.config.project}/fork/${targetFork}`
      );

      return response.data;
    } catch (error: any) {
      logError('Failed to get fork info', error);
      throw error;
    }
  }
}

/**
 * Factory function to create TenderlyProvider from environment variables
 */
export function createTenderlyProvider(options?: Partial<TenderlyForkConfig>): TenderlyProvider {
  const config: TenderlyForkConfig = {
    apiKey: options?.apiKey || process.env.TENDERLY_API_KEY || '',
    user: options?.user || process.env.TENDERLY_USER || '',
    project: options?.project || process.env.TENDERLY_PROJECT || '',
    network: options?.network || process.env.TENDERLY_NETWORK || 'mainnet',
    blockNumber: options?.blockNumber,
    chainId: options?.chainId || 1,
  };

  if (!config.apiKey || !config.user || !config.project) {
    throw new Error(
      'Missing Tenderly configuration. Set TENDERLY_API_KEY, TENDERLY_USER, and TENDERLY_PROJECT environment variables.'
    );
  }

  return new TenderlyProvider(config);
}
