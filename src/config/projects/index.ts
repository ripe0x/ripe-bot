/**
 * Project registry.
 *
 * Every project that the bot can run is registered here. To plug in a new
 * one: drop a `ProjectConfig` file alongside the existing ones, import it,
 * and call `projects.set(...)` below.
 *
 * Projects whose env vars (contract addresses, etc.) aren't set will be
 * silently skipped at boot — see each project's config file for the exact
 * vars it reads.
 */
import type { ProjectConfig } from '../../types.js';
import { tbamConfig } from './tbam.js';
import { valueDiscoveryConfig } from './value-discovery.js';
import { distributionsConfig } from './distributions.js';
import { ripeConfig } from './ripe.js';
import { layerBurnsConfig } from './layer-burns.js';

// Registry of all project configurations
const projects: Map<string, ProjectConfig> = new Map();

// Register TBAM
projects.set(tbamConfig.id, tbamConfig);

// Register Value Discovery
projects.set(valueDiscoveryConfig.id, valueDiscoveryConfig);

// Register Distributions
projects.set(distributionsConfig.id, distributionsConfig);

// Register Funding Works Ripe
projects.set(ripeConfig.id, ripeConfig);

// Register LAYER burn events
projects.set(layerBurnsConfig.id, layerBurnsConfig);

/**
 * Get all registered projects
 */
export function getAllProjects(): ProjectConfig[] {
  return Array.from(projects.values());
}

/**
 * Get a project by ID
 */
export function getProject(id: string): ProjectConfig | undefined {
  return projects.get(id);
}

/**
 * Get projects that operate on a specific chain
 */
export function getProjectsForChain(chainId: number): ProjectConfig[] {
  return getAllProjects().filter((p) => p.chains.includes(chainId));
}

/**
 * Check if a project exists
 */
export function hasProject(id: string): boolean {
  return projects.has(id);
}

/**
 * Get all unique chain IDs across all projects
 */
export function getAllChainIds(): number[] {
  const chainIds = new Set<number>();
  for (const project of projects.values()) {
    for (const chainId of project.chains) {
      chainIds.add(chainId);
    }
  }
  return Array.from(chainIds);
}

/**
 * Register a new project (for dynamic loading)
 */
export function registerProject(config: ProjectConfig): void {
  projects.set(config.id, config);
}
