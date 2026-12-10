import Link from "next/link";

import { listMyNotifications } from "../../../src/server/modules/approvals/notification-service";
import { MarkAllReadButton } from "../../../components/features/approvals/approval-client";
import { Card } from "../../../components/ui/card";
import { PageHeader } from "../../../components/ui/page-header";
import { EmptyState, LoadFailure } from "../../../components/ui/states";
import { formatDateTimeLocal } from "../../../lib/format";
import { getPageContext, load } from "../../../lib/server/page-context";

export const metadata = { title: "Notifications · Operis" };

type Inbox = Awaited<ReturnType<typeof listMyNotifications>>;

export default async function NotificationsPage() {
  const ctx = await getPageContext();
  const res = await load<Inbox>(() => listMyNotifications(ctx.session, { limit: 100 }));
  if (!res.ok) return <LoadFailure status={res.status} message={res.message} what="your notifications" />;
  const { unread, rows } = res.data;
  return (
    <>
      <PageHeader title="Notifications" description="Things that need you, or that changed on something you asked for." actions={<><Link href="/account/notifications" className="text-sm text-primary hover:underline">Email settings</Link><MarkAllReadButton disabled={unread === 0} /></>} />
      {rows.length === 0 ? (
        <EmptyState title="Nothing yet">Approval requests and decisions appear here.</EmptyState>
      ) : (
        <Card>
          <ul className="divide-y divide-border">
            {rows.map((n) => (
              <li key={n.id} className={n.readAt ? "px-4 py-3 text-sm text-muted-foreground" : "px-4 py-3 text-sm"}>
                <div className="flex flex-wrap items-baseline gap-x-2">
                  {!n.readAt ? <span className="size-2 rounded-full bg-primary" aria-label="Unread" /> : null}
                  {n.link ? <Link href={n.link} className="font-medium text-primary hover:underline">{n.title}</Link> : <span className="font-medium">{n.title}</span>}
                  <span className="text-xs text-muted-foreground">{formatDateTimeLocal(new Date(n.createdAt).toISOString())}</span>
                </div>
                {n.body ? <p className="mt-0.5">{n.body}</p> : null}
              </li>
            ))}
          </ul>
        </Card>
      )}
    </>
  );
}
