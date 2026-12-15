import { getSupabase } from "./supabase/client";

const KEY = "premium-store-device-block";
const DEVICE_KEY = "premium-store-device-id";
const TEN_YEARS = 10 * 365 * 24 * 60 * 60;

export const DEVICE_BLOCKED_MESSAGE = "This device is blocked. Please contact support.";

export function markDeviceBlocked() {
  try {
    localStorage.setItem(KEY, "blocked");
  } catch {}
}

export function deviceBlocked() {
  try {
    return localStorage.getItem(KEY) === "blocked";
  } catch {
    return false;
  }
}

function savedDeviceId() {
  try {
    const saved = localStorage.getItem(DEVICE_KEY);
    if (saved) return saved;
  } catch {}
  return document.cookie.match(/(?:^|; )ps_device=([^;]+)/)?.[1] ?? null;
}

function deviceId() {
  const id = savedDeviceId() ?? crypto.randomUUID();
  try {
    localStorage.setItem(DEVICE_KEY, id);
  } catch {}
  document.cookie = `ps_device=${id}; max-age=${TEN_YEARS}; path=/; SameSite=Lax`;
  return id;
}

export async function deviceBlockedOnServer() {
  const { data } = await getSupabase("customer").rpc("device_blocked", { device: deviceId() });
  if (data === true) markDeviceBlocked();
  return data === true;
}

const appVersion = (process.env.NEXT_PUBLIC_BUILD_ID ?? "").slice(0, 7);

export async function recordDevice() {
  const { data } = await getSupabase("customer").rpc("record_device", { device: deviceId(), version: appVersion });
  if (data === true) markDeviceBlocked();
  return data === true;
}
