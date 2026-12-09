"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useEffect, useState } from "react";
import { Bell } from "lucide-react";

const POLL_MS = 60_000;

/** Unread count for the signed-in user. Polls gently and pauses while the tab is hidden. */
export function NotificationBell() {
  const [unread, setUnread] = useState<number | null>(null);
  const pathname = usePathname();

  useEffect(() => {
    let stopped = false;
    async function poll() {
      if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
      try {
        const res = await fetch("/api/v1/notifications?unreadOnly=true&limit=1", { cache: "no-store" });
        if (!res.ok) return;
        const j = (await res.json()) as { data?: { unread?: number } };
        if (!stopped && typeof j.data?.unread === "number") setUnread(j.data.unread);
      } catch {
        // Offline or no fetch (tests): keep the last known count.
      }
    }
    void poll();
    const t = setInterval(() => void poll(), POLL_MS);
    return () => {
      stopped = true;
      clearInterval(t);
    };
  }, [pathname]);

  const label = unread ? `Notifications, ${unread} unread` : "Notifications";
  return (
    <Link href="/notifications" aria-label={label} className="relative rounded-md p-2 outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring">
      <Bell className="size-4" aria-hidden />
      {unread ? (
        <span className="absolute -right-0.5 -top-0.5 min-w-4 rounded-full bg-destructive px-1 text-center text-[10px] font-semibold leading-4 text-white" aria-hidden>
          {unread > 99 ? "99+" : unread}
        </span>
      ) : null}
    </Link>
  );
}
