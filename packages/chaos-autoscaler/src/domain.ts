import type { ContainerSummary } from './infra.js';

export const LABEL = {
  chaosTarget: 'com.skylock.chaos-target',
  replicaGroup: 'com.skylock.replica-group',
  nodeId: 'com.skylock.node-id',
  composeService: 'com.docker.compose.service',
} as const;

const KNOWN_STATES = new Set(['created', 'running', 'paused', 'restarting', 'removing', 'exited', 'dead']);
const KNOWN_HEALTH = new Set(['starting', 'healthy', 'unhealthy']);

export interface TopologyContainer {
  name: string;
  service: string;
  replicaGroup: string | null;
  nodeId: string | null;
  state: string;
  health: string;
  role: string | null;
  aliases: string[];
  chaosTarget: boolean;
  cpuNano: number | null;
}

/** Proyección pura `Docker → contrato /v1/topology` (docs/openapi/chaos.yaml#/components/schemas/Topology). */
export function toTopologyContainer(c: ContainerSummary, aliasNetwork: string, role: string | null): TopologyContainer {
  return {
    name: c.name,
    service: c.labels[LABEL.composeService] ?? c.name,
    replicaGroup: c.labels[LABEL.replicaGroup] ?? null,
    nodeId: c.labels[LABEL.nodeId] ?? null,
    state: KNOWN_STATES.has(c.state) ? c.state : 'dead',
    health: KNOWN_HEALTH.has(c.status) ? c.status : 'none',
    role,
    // Solo interesan los alias móviles (ADR-0002 D2); los de skylock-net son fijos.
    // Docker añade siempre el nombre del contenedor y del servicio como alias: no son móviles.
    aliases: (c.networks[aliasNetwork] ?? []).filter((a) => a !== c.name && a !== c.labels[LABEL.composeService]),
    chaosTarget: c.labels[LABEL.chaosTarget] === 'true',
    cpuNano: c.cpuNano,
  };
}

export function sortTopology(list: TopologyContainer[]): TopologyContainer[] {
  return [...list].sort((a, b) => a.service.localeCompare(b.service) || (a.nodeId ?? '').localeCompare(b.nodeId ?? ''));
}
