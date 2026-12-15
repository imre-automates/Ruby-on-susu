import { createClient, type SupabaseClient } from '@supabase/supabase-js';

const url = import.meta.env.VITE_SUPABASE_URL as string | undefined;
const anonKey = import.meta.env.VITE_SUPABASE_ANON_KEY as string | undefined;

export const isConfigured = Boolean(url && anonKey && !url.includes('YOUR-PROJECT'));

export const supabase: SupabaseClient | null = isConfigured
  ? createClient(url!, anonKey!)
  : null;

// supabase-js's own default storage key (we never override it, so existing
// sessions keep working) — "sb-<project-ref>-auth-token". Checking this
// directly lets the app know a login is stored WITHOUT waiting on
// getSession(), which while offline retries a token refresh for ~a minute
// before giving up (see Authed() in App.tsx).
const AUTH_STORAGE_KEY = isConfigured
  ? `sb-${new URL(url!).hostname.split('.')[0]}-auth-token`
  : null;

export function hasStoredLogin(): boolean {
  if (!AUTH_STORAGE_KEY) return false;
  try {
    return localStorage.getItem(AUTH_STORAGE_KEY) !== null;
  } catch {
    return false;
  }
}
