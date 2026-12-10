import { getMyNotificationPreferences } from "../../../../src/server/modules/approvals/notification-service";
import { EmailPreferenceForm } from "../../../../components/features/approvals/approval-client";
import { PageHeader } from "../../../../components/ui/page-header";
import { getPageContext } from "../../../../lib/server/page-context";

export const metadata = { title: "Notification settings · Operis" };

export default async function NotificationSettingsPage() {
  const ctx = await getPageContext();
  const prefs = await getMyNotificationPreferences(ctx.session);
  return (
    <>
      <PageHeader title="Notification settings" crumbs={[{ label: "Notifications", href: "/notifications" }, { label: "Settings" }]} />
      <EmailPreferenceForm emailNotifications={prefs.emailNotifications} email={ctx.me.email} />
    </>
  );
}
