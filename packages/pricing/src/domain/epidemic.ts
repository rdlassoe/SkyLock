import type { Rng } from '@skylock/shared';

/**
 * Modelo de difusión push-pull por rondas síncronas: en cada ronda TODO nodo contacta a
 * `fanout` peers al azar; cada intercambio falla con probabilidad `loss`; si cualquiera de los
 * dos extremos tiene la actualización, ambos la tienen al terminar. Devuelve el número de rondas
 * hasta que los `n` nodos la tienen (o `maxRounds + 1` si no ocurrió).
 */
export function roundsToSpread(n: number, fanout: number, loss: number, rng: Rng, maxRounds = 100): number {
  const has = new Array<boolean>(n).fill(false);
  has[0] = true;
  for (let round = 1; round <= maxRounds; round++) {
    const snapshot = [...has];
    for (let i = 0; i < n; i++) {
      const peers = Array.from({ length: n }, (_, k) => k).filter((k) => k !== i);
      for (let f = 0; f < Math.min(fanout, peers.length); f++) {
        const j = f + Math.floor(rng.next() * (peers.length - f));
        [peers[f], peers[j]] = [peers[j] as number, peers[f] as number];
        const peer = peers[f] as number;
        if (rng.next() < loss) continue;
        if (snapshot[i] || snapshot[peer]) {
          has[i] = true;
          has[peer] = true;
        }
      }
    }
    if (has.every(Boolean)) return round;
  }
  return maxRounds + 1;
}

export interface SpreadStats {
  trials: number;
  pWithin: Record<number, number>;
  mean: number;
  max: number;
}

export function spreadStats(n: number, fanout: number, loss: number, trials: number, rng: Rng): SpreadStats {
  const results = Array.from({ length: trials }, () => roundsToSpread(n, fanout, loss, rng));
  const pWithin: Record<number, number> = {};
  for (const r of [1, 2, 3, 4, 5, 6, 8, 10]) pWithin[r] = results.filter((x) => x <= r).length / trials;
  return {
    trials,
    pWithin,
    mean: results.reduce((a, b) => a + b, 0) / trials,
    max: Math.max(...results),
  };
}
