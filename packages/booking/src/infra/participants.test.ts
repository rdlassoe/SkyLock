import { describe, expect, it } from 'vitest';
import { ReadinessGate } from './participants.js';

describe('ReadinessGate (histéresis de readiness de participantes)', () => {
  it('empieza no listo y pasa a listo con el primer sondeo correcto', () => {
    const g = new ReadinessGate(2);
    expect(g.ready).toBe(false);
    g.success();
    expect(g.ready).toBe(true);
  });

  it('un fallo aislado NO lo marca como no listo', () => {
    const g = new ReadinessGate(2);
    g.success();
    g.failure();
    expect(g.ready).toBe(true);
    g.success();
    g.failure();
    expect(g.ready).toBe(true); // el éxito intermedio reinicia el contador
  });

  it('N fallos seguidos lo marcan como no listo', () => {
    const g = new ReadinessGate(2);
    g.success();
    g.failure();
    g.failure();
    expect(g.ready).toBe(false);
    g.success();
    expect(g.ready).toBe(true);
  });
});
