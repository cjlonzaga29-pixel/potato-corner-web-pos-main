'use client';

import { useState } from 'react';
import type { PayRateEmployeeView } from '@potato-corner/shared';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { useRestSchedule } from '@/hooks/queries/use-payroll';

const weekdays = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

export function PayrollRestScheduleForm({
  branchId,
  employees,
}: {
  branchId: string;
  employees: PayRateEmployeeView[];
}) {
  const [employeeId, setEmployeeId] = useState('');
  const [effective, setEffective] = useState('');
  const [days, setDays] = useState<number[]>([]);
  const [reason, setReason] = useState('');
  const save = useRestSchedule(branchId);
  return (
    <form
      className="grid gap-3 rounded-lg border p-4"
      onSubmit={(event) => {
        event.preventDefault();
        save.mutate(
          {
            employee_id: employeeId,
            effective_from: effective,
            weekdays: days,
            reason: reason.trim(),
          },
          {
            onSuccess: () => {
              setEffective('');
              setDays([]);
              setReason('');
            },
          },
        );
      }}
    >
      <h2 className="font-semibold">Recurring rest days</h2>
      <div className="grid gap-3 sm:grid-cols-2">
        <label className="grid gap-1 text-sm">
          Employee
          <select
            required
            className="bg-background min-h-10 rounded-md border px-2"
            value={employeeId}
            onChange={(event) => setEmployeeId(event.target.value)}
          >
            <option value="">Select employee</option>
            {employees
              .filter((employee) => employee.assignment === 'current')
              .map((employee) => (
                <option value={employee.employee_id} key={employee.employee_id}>
                  {employee.name}
                </option>
              ))}
          </select>
        </label>
        <label className="grid gap-1 text-sm">
          Effective from
          <Input
            type="date"
            required
            value={effective}
            onChange={(event) => setEffective(event.target.value)}
          />
        </label>
      </div>
      <fieldset className="flex flex-wrap gap-4">
        <legend className="mb-2 text-sm">Rest weekdays</legend>
        {weekdays.map((name, index) => (
          <label className="flex items-center gap-1 text-sm" key={name}>
            <input
              type="checkbox"
              checked={days.includes(index)}
              onChange={(event) =>
                setDays(
                  event.target.checked ? [...days, index] : days.filter((day) => day !== index),
                )
              }
            />
            {name}
          </label>
        ))}
      </fieldset>
      <p className="text-muted-foreground text-xs">
        An empty selection records an explicit schedule with no recurring rest days.
      </p>
      <label className="grid gap-1 text-sm">
        Reason
        <Input
          required
          minLength={3}
          maxLength={500}
          value={reason}
          onChange={(event) => setReason(event.target.value)}
        />
      </label>
      <div>
        <Button type="submit" disabled={save.isPending}>
          Save recurring rest days
        </Button>
      </div>
    </form>
  );
}
