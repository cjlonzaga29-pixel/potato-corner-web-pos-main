import { ReportsSectionTabs } from '@/components/reports/reports-section-tabs';
import { AdminDsr } from '@/components/reports/admin-dsr';

export default function AdminDsrPage() {
  return <div className="space-y-4">
    <ReportsSectionTabs basePath="/admin/reports" />
    <AdminDsr />
  </div>;
}
