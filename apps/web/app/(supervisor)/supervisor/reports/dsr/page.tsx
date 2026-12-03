import { ReportsSectionTabs } from '@/components/reports/reports-section-tabs';
import { SupervisorDsr } from '@/components/reports/supervisor-dsr';

export default function SupervisorDsrPage() {
  return (
    <div className="space-y-4">
      <ReportsSectionTabs basePath="/supervisor/reports" />
      <SupervisorDsr />
    </div>
  );
}
