/** Fuente de aleatoriedad inyectable: `next()` ∈ [0, 1). */
export interface Rng {
  next(): number;
}

export const mathRng: Rng = { next: () => Math.random() };

/**
 * mulberry32: PRNG de 32 bits, rápido y suficiente para jitter y selección de peers.
 * Con semilla fija los tests de backoff y gossip son reproducibles.
 */
export function seededRng(seed: number): Rng {
  let state = seed >>> 0;
  return {
    next(): number {
      state = (state + 0x6d2b79f5) >>> 0;
      let t = state;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    },
  };
}

/** Entero uniforme en [min, max]. */
export function randomInt(rng: Rng, min: number, max: number): number {
  return min + Math.floor(rng.next() * (max - min + 1));
}
