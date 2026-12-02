'use client';

import { Suspense } from 'react';
import Link from 'next/link';
import { TicketPercent } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Card, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';

export default function SupervisorSettingsPage() {
  return (
    <div className="app-section app-section-gap">
      <div>
        <h1 className="text-xl font-semibold">Settings</h1>
        <p className="text-muted-foreground text-sm">Discount types for the branches you manage.</p>
      </div>

      {/* useSelectedBranch reads search params, which needs a Suspense boundary. */}
      <Suspense fallback={null}>
        <Card>
          <CardHeader className="gap-2 sm:flex-row sm:items-center sm:justify-between sm:space-y-0">
            <div className="min-w-0 space-y-1">
              <CardTitle>Discount types</CardTitle>
              <CardDescription>The discounts cashiers can choose from at checkout.</CardDescription>
            </div>
            <Button asChild variant="outline" className="min-h-10 w-full shrink-0 gap-2 sm:w-auto">
              <Link href="/supervisor/discounts">
                <TicketPercent className="h-4 w-4" aria-hidden="true" />
                Open Discounts
              </Link>
            </Button>
          </CardHeader>
        </Card>
      </Suspense>
    </div>
  );
}
