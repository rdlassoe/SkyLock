import { z } from 'zod';

/** Booleano de variable de entorno ("true"/"false"/"1"/"0"). */
export const envBool = (def: boolean) =>
  z
    .enum(['true', 'false', '1', '0'])
    .default(def ? 'true' : 'false')
    .transform((v) => v === 'true' || v === '1');

export const envInt = (def: number, min = 0, max = Number.MAX_SAFE_INTEGER) =>
  z.coerce.number().int().min(min).max(max).default(def);

export const envNumber = (def: number, min = -Infinity, max = Infinity) =>
  z.coerce.number().min(min).max(max).default(def);

export const envUrl = z.string().url();

/** "a,b , c" → ["a","b","c"] (URLs validadas). */
export const envUrlList = z
  .string()
  .transform((s) =>
    s
      .split(',')
      .map((x) => x.trim())
      .filter(Boolean),
  )
  .pipe(z.array(z.string().url()).min(1));

/** "1=http://x:1,2=http://y:2" → { "1": "http://x:1", "2": "http://y:2" }. */
export const envPeerMap = z.string().transform((s, ctx) => {
  const out: Record<string, string> = {};
  for (const raw of s.split(',')) {
    const part = raw.trim();
    if (!part) continue;
    const eq = part.indexOf('=');
    const id = part.slice(0, eq).trim();
    const url = part.slice(eq + 1).trim();
    if (eq <= 0 || !z.string().url().safeParse(url).success) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: `Entrada inválida "${part}" (formato id=url)` });
      return z.NEVER;
    }
    out[id] = url;
  }
  if (Object.keys(out).length === 0) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Mapa de peers vacío' });
    return z.NEVER;
  }
  return out;
});

/** "1=a,2=b" → { "1": "a", "2": "b" } (sin validar los valores como URL). */
export const envMap = z.string().transform((s, ctx) => {
  const out: Record<string, string> = {};
  for (const raw of s.split(',')) {
    const part = raw.trim();
    if (!part) continue;
    const eq = part.indexOf('=');
    if (eq <= 0 || eq === part.length - 1) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: `Entrada inválida "${part}" (formato clave=valor)` });
      return z.NEVER;
    }
    out[part.slice(0, eq).trim()] = part.slice(eq + 1).trim();
  }
  return out;
});

export const baseConfigSchema = z.object({
  SERVICE_NAME: z.string().min(1),
  NODE_ID: z.string().min(1),
  PORT: z.coerce.number().int().min(1).max(65535),
  NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  CHAOS_TOKEN: z.string().min(6, 'CHAOS_TOKEN debe tener al menos 6 caracteres'),
  ADMIN_TOKEN: z.string().min(6, 'ADMIN_TOKEN debe tener al menos 6 caracteres'),
  FAULT_INJECTION_ENABLED: envBool(false),
  BUILD_SHA: z.string().default('dev'),
  SHUTDOWN_TIMEOUT_MS: envInt(5000, 100, 60000),
});

export type BaseConfig = z.infer<typeof baseConfigSchema>;

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConfigError';
  }
}

/** Valida `env` y falla rápido con un mensaje que lista cada variable inválida (§5.6). */
export function loadConfig<S extends z.ZodTypeAny>(schema: S, env: NodeJS.ProcessEnv = process.env): z.infer<S> {
  // Las cadenas vacías se tratan como ausentes para que apliquen los defaults.
  const cleaned: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) {
    if (v !== undefined && v !== '') cleaned[k] = v;
  }
  const r = schema.safeParse(cleaned);
  if (!r.success) {
    const lines = r.error.issues.map((i: z.ZodIssue) => `  - ${i.path.join('.') || '(root)'}: ${i.message}`);
    throw new ConfigError(`Configuración inválida:\n${lines.join('\n')}`);
  }
  return r.data as z.infer<S>;
}
