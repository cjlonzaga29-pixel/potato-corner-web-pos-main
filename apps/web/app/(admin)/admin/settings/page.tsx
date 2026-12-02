'use client';

import { Suspense } from 'react';
import { useRouter, usePathname, useSearchParams } from 'next/navigation';
import { Tabs, TabsList, TabsTrigger, TabsContent } from '@/components/ui/tabs';
import { NotificationPreferencesSection } from '@/components/settings/notification-preferences-section';
import { BranchDiscountSettingsSection } from '@/components/settings/branch-discount-settings-section';
import { ManualDiscountTypesSection } from '@/components/settings/manual-discount-types-section';
import { WriteGateSettingsSection } from '@/components/settings/write-gate-settings-section';

const TABS = ['notifications', 'discounts', 'write-gate'] as const;
type TabValue = (typeof TABS)[number];
const DEFAULT_TAB: TabValue = 'notifications';

function isTabValue(value: string | null): value is TabValue {
  return TABS.includes(value as TabValue);
}

function SettingsPageContent() {
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();

  const tabParam = searchParams.get('tab');
  const activeTab: TabValue = isTabValue(tabParam) ? tabParam : DEFAULT_TAB;

  function handleTabChange(value: string) {
    const params = new URLSearchParams(searchParams.toString());
    params.set('tab', value);
    router.push(`${pathname}?${params.toString()}`, { scroll: false });
  }

  return (
    <div className="app-section app-section-gap">
      <div>
        <h1 className="text-xl font-semibold">System Settings</h1>
        <p className="text-muted-foreground text-sm">
          Notifications, discounts and write gate configuration.
        </p>
      </div>

      <Tabs value={activeTab} onValueChange={handleTabChange}>
        <TabsList>
          <TabsTrigger value="notifications">Notifications</TabsTrigger>
          <TabsTrigger value="discounts">Discounts</TabsTrigger>
          <TabsTrigger value="write-gate">Write Gate</TabsTrigger>
        </TabsList>

        <TabsContent value="notifications">
          <NotificationPreferencesSection />
        </TabsContent>

        <TabsContent value="discounts" className="space-y-4">
          {/* POS-PERF-P55 — read-only for Super Admin; supervisors manage their branches' types. */}
          <ManualDiscountTypesSection />
          {/* POS-PERF-P63 — VAT retired: no statutory rate editors; only the per-branch discount decision remains. */}
          <BranchDiscountSettingsSection />
        </TabsContent>

        <TabsContent value="write-gate">
          <WriteGateSettingsSection />
        </TabsContent>
      </Tabs>
    </div>
  );
}

export default function SettingsPage() {
  return (
    <Suspense fallback={<div>Loading settings...</div>}>
      <SettingsPageContent />
    </Suspense>
  );
}
