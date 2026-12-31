import { createClient, type SupabaseClient } from '@supabase/supabase-js';

export const USE_SUPABASE: boolean =
  String(import.meta.env?.VITE_USE_SUPABASE ?? 'false').trim().toLowerCase() === 'true';

export const SUPABASE_URL: string = String(import.meta.env?.VITE_SUPABASE_URL ?? '').trim().replace(/\/+$/, '');
export const SUPABASE_ANON_KEY: string = String(import.meta.env?.VITE_SUPABASE_ANON_KEY ?? '').trim();
export const SUPABASE_DB_SCHEMA: string =
  String(import.meta.env?.VITE_SUPABASE_DB_SCHEMA ?? 'beta_firebase_import').trim() || 'beta_firebase_import';
export const PROOF_BUCKET = 'submission-proofs';

if (!/^[a-z][a-z0-9_]*$/.test(SUPABASE_DB_SCHEMA)) {
  throw new Error(`Invalid VITE_SUPABASE_DB_SCHEMA: ${SUPABASE_DB_SCHEMA}`);
}

export function isSupabaseConfigured(): boolean {
  return Boolean(USE_SUPABASE && SUPABASE_URL && SUPABASE_ANON_KEY);
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
let cachedClient: SupabaseClient<any, any, any> | null = null;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function getSupabaseClient(): SupabaseClient<any, any, any> {
  if (!USE_SUPABASE) {
    throw new Error('Supabase client requested while VITE_USE_SUPABASE is false.');
  }
  if (!SUPABASE_URL || !SUPABASE_ANON_KEY) {
    throw new Error(
      'VITE_USE_SUPABASE is true, but VITE_SUPABASE_URL or VITE_SUPABASE_ANON_KEY is missing.'
    );
  }
  if (!cachedClient) {
    cachedClient = createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
      db: { schema: SUPABASE_DB_SCHEMA },
      auth: { persistSession: false, autoRefreshToken: false }
    });
  }
  return cachedClient;
}
