/** Fórmula de precio dinámico (RF-PRICE-04). Función pura y determinista. */

export interface PriceParams {
  alpha: number;
  beta: number;
  surgeCap: number;
}

export interface PriceInputs {
  /** Centavos. */
  basePrice: number;
  /** 0..1 */
  occupancy: number;
  /** 0..1 */
  normalizedDemand: number;
}

const STEP = 50;
const clamp01 = (x: number): number => (Number.isFinite(x) ? Math.min(1, Math.max(0, x)) : 0);

/**
 * price = base · (1 + α·occupancy² + β·normalizedDemand)
 * con piso = base, techo = base · surgeCap y redondeo hacia arriba a múltiplos de 50 centavos.
 * El techo se redondea hacia ABAJO para no superar nunca el cap; nunca negativo.
 */
export function computePrice(input: PriceInputs, p: PriceParams): number {
  const base = Math.max(0, Math.round(input.basePrice));
  if (base === 0) return 0;
  const occ = clamp01(input.occupancy);
  const dem = clamp01(input.normalizedDemand);
  const raw = base * (1 + p.alpha * occ * occ + p.beta * dem);
  const ceiling = Math.floor((base * p.surgeCap) / STEP) * STEP;
  const rounded = Math.ceil(raw / STEP) * STEP;
  return Math.max(base, Math.min(rounded, Math.max(base, ceiling)));
}
