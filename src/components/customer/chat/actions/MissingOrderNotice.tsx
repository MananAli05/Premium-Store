"use client";

import { useEffect, useState } from "react";
import { Loader2 } from "lucide-react";
import { hasOpenOrderOnServer, refreshData } from "@/lib/supabase/sync";
import BackToMenuButton from "./BackToMenuButton";

const RETRY_MS = 3000;

export default function MissingOrderNotice({ customerId }: { customerId: string }) {
  const [noOpenOrder, setNoOpenOrder] = useState(false);

  useEffect(() => {
    let stopped = false;
    let timer: ReturnType<typeof setTimeout>;

    async function check() {
      const open = await hasOpenOrderOnServer(customerId);
      if (stopped) return;
      if (open === false) {
        setNoOpenOrder(true);
        return;
      }
      await refreshData().catch(() => {});
      if (!stopped) timer = setTimeout(check, RETRY_MS);
    }

    void check();
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, [customerId]);

  if (noOpenOrder) return <BackToMenuButton customerId={customerId} />;

  return (
    <div className="max-w-[560px] mx-auto flex items-center justify-center gap-2 py-3 text-[13.5px] text-[var(--muted)]">
      <Loader2 size={16} className="animate-spin" />
      Loading your order…
    </div>
  );
}
