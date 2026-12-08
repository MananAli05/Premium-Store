"use client";

import { useEffect } from "react";
import { getOrderWork, hasWaitingReplies } from "@/lib/store/connection";
import { botIsTyping, hasUnsentSteps } from "@/lib/supabase/sync";

const runningVersion = process.env.NEXT_PUBLIC_BUILD_ID ?? "";
const CHECK_EVERY_MS = 5 * 60_000;

async function latestVersion() {
  const response = await fetch("/api/version", { cache: "no-store" }).catch(() => null);
  if (!response?.ok) return null;
  const { version } = (await response.json().catch(() => ({}))) as { version?: string };
  return version || null;
}

const busy = () => hasUnsentSteps() || getOrderWork() !== null || botIsTyping() || hasWaitingReplies();

export function useAutoUpdate(ready: boolean) {
  useEffect(() => {
    if (!ready || !runningVersion) return;

    const updateIfNew = async () => {
      if (document.visibilityState !== "visible" || busy()) return;
      const latest = await latestVersion();
      if (latest && latest !== runningVersion && !busy()) window.location.reload();
    };

    void updateIfNew();
    const timer = setInterval(updateIfNew, CHECK_EVERY_MS);
    document.addEventListener("visibilitychange", updateIfNew);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", updateIfNew);
    };
  }, [ready]);
}
