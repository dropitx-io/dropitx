"use client";

import { useState } from "react";
import { periodLabel, type ProPriceWords } from "@/lib/billing";
import { cn } from "@/lib/utils";

/**
 * The Pro price in the landing pricing section, with the monthly or the
 * yearly choice. The prices come from the API and arrive here as words;
 * nothing is written in the web. With one price there is no choice to make.
 */
export function ProPrice({ options }: { options: ProPriceWords[] }) {
  const [period, setPeriod] = useState<ProPriceWords["period"]>(options[0]?.period ?? "monthly");
  const shown = options.find((option) => option.period === period) ?? options[0];
  if (!shown) return null;

  return (
    <div className="grid gap-3">
      {options.length > 1 && (
        <div role="group" aria-label="Billing period" className="flex gap-1.5">
          {options.map((option) => (
            <button
              key={option.period}
              type="button"
              aria-pressed={option.period === shown.period}
              onClick={() => setPeriod(option.period)}
              className={cn("pill", option.period === shown.period && "pill-active")}
            >
              {periodLabel(option.period)}
            </button>
          ))}
        </div>
      )}
      <p className="plan-price">
        <span className="stat">{shown.price}</span>
        <span>{shown.per}</span>
      </p>
    </div>
  );
}
